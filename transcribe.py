import os
import sys
import time
import queue
import logging
import threading
import io
import requests
import numpy as np
from scipy.io import wavfile
from concurrent.futures import ThreadPoolExecutor

# Import for fuzzy matching
try:
    from rapidfuzz import process, fuzz
except ImportError:
    print("Installing rapidfuzz...")
    os.system("pip install rapidfuzz")
    from rapidfuzz import process, fuzz

# --- Configuration ---
class Config:
    # Audio Settings
    SAMPLE_RATE = 16000
    CHANNELS = 1
    CHUNK_DURATION_S = 2.0  
    STEP_DURATION_S = 1.0   # Send every 1 second (50% overlap)
    
    # API Settings
    SARVAM_API_URL = "https://api.sarvam.ai/speech-to-text"
    API_KEY_ENV = "sk_k5kowguq_C4ZX2Fp1SGfdnUgr31et4IXV"
    
    # Retry Logic
    MAX_RETRIES = 2
    BACKOFF_FACTOR = 0.3
    
    # Distress Settings
    DISTRESS_CONFIDENCE_THRESHOLD = 0.7
    FUZZY_MATCH_THRESHOLD = 80

# --- Logging Setup ---
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s | %(levelname)s | %(message)s',
    handlers=[logging.StreamHandler(sys.stdout)]
)
logger = logging.getLogger("IndicTranscriber")

# --- Distress Filter Logic ---
class DistressFilter:
    def __init__(self):
        # LAYER 1: Universal Distress Word Bank (22 Official Indian Languages + English)
        self.DISTRESS_WORDS = {
            "en": ["help", "emergency", "save me", "please help", "danger", "police", "ambulance", "hurt", "pain", "stop"],
            "hi": ["मदद", "बचाओ", "पुलिस", "दर्द", "खतरा"],  # Hindi
            "bn": ["সাহায্য", "বাঁচাও", "পুলিশ", "বিপদ"],      # Bengali
            "te": ["సహాయం", "రక్షించండి", "కాపాడండి", "ఆపద"], # Telugu
            "ta": ["உதவி", "காப்பாற்று", "ஆபத்து", "வலி"],    # Tamil
            "mr": ["मदत", "वाचवा", "धोका", "पोलीस"],          # Marathi
            "gu": ["મદદ", "બચાવો", "ખતરો", "પોલીસ"],          # Gujarati
            "kn": ["ಸಹಾಯ", "ಉಳಿಸಿ", "ಅಪಾಯ", "ರಕ್ಷಿಸಿ"],       # Kannada
            "ml": ["സഹായം", "രക്ഷിക്കൂ", "അപകടം"],            # Malayalam
            "pa": ["ਮਦਦ", "ਬਚਾਓ", "ਖਤਰਾ", "ਪੁਲਿਸ"],           # Punjabi
            "ur": ["مدد", "بچاؤ", "خطرہ", "پولیس"],           # Urdu
            "or": ["ସହାୟତା", "ବଞ୍ଚାଅ", "ବିପଦ"],               # Odia
            "as": ["সাহায্য", "বাঁচাও", "বিপদ"],              # Assamese
            "mai": ["मदद", "बचाऊ", "खतरा"],                   # Maithili
            "san": ["सहाय्य", "रक्ष", "विपद"],                # Sanskrit
            "kok": ["मदत", "वाचवा", "धोका"],                  # Konkani
            "mni": ["ꯍꯦꯜꯞ", "ꯁꯥꯕ"],                          # Manipuri
            "ne": ["मद्दत", "बचाउ", "खतरा"],                  # Nepali
            "ks": ["مدد", "بچاؤ"],                            # Kashmiri
            "sd": ["مدد", "بچايو"],                           # Sindhi
            "doi": ["मदद", "बचाओ"],                           # Dogri
            "brx": ["मदद", "बचाओ"],                           # Bodo
            "sat": ["ᱥᱟᱦᱟᱭ", "ᱵᱟᱪᱟᱣ"],                        # Santali
        }
        
        # Flatten for global search
        self.ALL_KEYWORDS = set()
        for words in self.DISTRESS_WORDS.values():
            for w in words:
                self.ALL_KEYWORDS.add(w.lower())
        
        # Semantic Patterns (English-based but adaptable)
        self.SEMANTIC_PATTERNS = [
            "don't leave me", "dont leave me",
            "hurting me", "hurt me",
            "cant breathe", "can't breathe",
            "im scared", "i'm scared",
            "please stop", "pls stop",
            "im trapped", "i'm trapped",
            "get off me", "leave me alone",
            "call 911", "call 100", "call 112"
        ]
        
        # Negative Context words (False positive reducers)
        self.NEGATIVE_CONTEXT = ["movie", "song", "film", "story", "joke", "acting", "scene", "drama", "lyrics"]

    def normalize_text(self, text: str) -> str:
        return text.lower().strip().replace('!', '').replace('.', '').replace(',', '').replace('?', '')

    def detect_distress(self, text: str, language: str = None) -> dict:
        """
        Main detection function.
        Returns dict with detection status, confidence, and reasons.
        """
        if not text or len(text) < 2:
            return {"distress": False, "confidence": 0.0, "reason": []}

        norm_text = self.normalize_text(text)
        words = norm_text.split()
        
        score = 0.0
        reasons = []
        
        # --- LAYER 5: Negative Filter ---
        for neg in self.NEGATIVE_CONTEXT:
            if neg in norm_text:
                return {"distress": False, "confidence": 0.0, "reason": ["Negative Context Found"]}

        # --- LAYER 1: Keyword Matching ---
        # Language specific check if code is provided
        if language and language in self.DISTRESS_WORDS:
            for kw in self.DISTRESS_WORDS[language]:
                if kw in norm_text:
                    score += 0.6
                    reasons.append(f"Keyword match ({language}): {kw}")
        
        # Global fallback check
        for kw in self.ALL_KEYWORDS:
             if kw in norm_text:
                 # Avoid double counting if already matched
                 if not any("Keyword match" in r for r in reasons):
                     score += 0.5
                     reasons.append(f"Global keyword match: {kw}")

        # --- LAYER 2: Fuzzy Matching ---
        # Check against all keywords if no direct match found yet, or to boost confidence
        if score < 0.8:
            match = process.extractOne(norm_text, self.ALL_KEYWORDS, scorer=fuzz.partial_ratio)
            if match:
                matched_word, fuzz_score, _ = match
                if fuzz_score >= Config.FUZZY_MATCH_THRESHOLD:
                    score += 0.4
                    reasons.append(f"Fuzzy match: {matched_word} ({fuzz_score}%)")

        # --- LAYER 3: Repetition & Urgency ---
        if len(words) >= 2:
            # Check for immediate repetition (e.g., "help help")
            for i in range(len(words) - 1):
                if fuzz.ratio(words[i], words[i+1]) > 85: # High similarity
                    # Check if the repeated word is significant?
                    # Even unknown words repeated urgently can be distress, but let's be careful
                    # Only boost if we already have some suspicion OR word is short/urgent style
                    score += 0.2
                    reasons.append(f"Repetition detected: {words[i]}")
                    break
        
        if "!" in text: # Original text had exclamation? (Not present in normalized)
             # Hard to know from STT if it includes punctuation, usually inferred.
             pass

        # --- LAYER 4: Semantic Intent ---
        for pattern in self.SEMANTIC_PATTERNS:
            if pattern in norm_text:
                score += 0.8 # High confidence for phrases
                reasons.append(f"Semantic pattern: {pattern}")
        
        # Cap score
        score = min(1.0, score)
        
        is_distress = score >= Config.DISTRESS_CONFIDENCE_THRESHOLD
        
        return {
            "distress": is_distress,
            "confidence": round(score, 2),
            "reason": reasons
        }

# --- Audio Capture ---
class AudioStream:
    def __init__(self):
        try:
            import sounddevice as sd
        except ImportError:
            logger.critical("Please install sounddevice: pip install sounddevice")
            sys.exit(1)
            
        self.queue = queue.Queue()
        self.running = False
        self.sd = sd

    def callback(self, indata, frames, time_info, status):
        if status:
            pass # Ignore status for cleaner output
        self.queue.put(indata.copy())

    def start(self):
        self.running = True
        self.stream = self.sd.InputStream(
            samplerate=Config.SAMPLE_RATE,
            channels=Config.CHANNELS,
            callback=self.callback,
            dtype='float32',
            blocksize=int(Config.SAMPLE_RATE * 0.1) # 100ms blocks
        )
        self.stream.start()
        print("\nMicrophone started. Speak now (Ctrl+C to stop)...\n")

    def stop(self):
        self.running = False
        if hasattr(self, 'stream'):
            self.stream.stop()
            self.stream.close()

    def get_audio(self):
        return self.queue.get()

# --- Sarvam API Client ---
class SarvamClient:
    def __init__(self):
        """
        API key resolution:
        - If environment variable SARVAM_API_KEY is set, use that.
        - Otherwise fall back to the hard-coded value in Config.API_KEY_ENV.
        """
        env_key = os.getenv("SARVAM_API_KEY")
        self.api_key = env_key or Config.API_KEY_ENV
        if not self.api_key:
            logger.critical(
                "Missing Sarvam API key. Set SARVAM_API_KEY env var or Config.API_KEY_ENV."
            )
            sys.exit(1)
        self.session = requests.Session()

    def transcribe(self, audio_bytes):
        headers = {"api-subscription-key": self.api_key}
        files = {"file": ("audio.wav", audio_bytes, "audio/wav")}
        data = {"model": "saarika:v2.5"}  # Stick to valid model

        try:
            response = self.session.post(
                Config.SARVAM_API_URL,
                headers=headers,
                files=files,
                data=data,
                timeout=3,
            )

            if response.status_code == 200:
                return response.json()
            else:
                logger.warning(
                    "Sarvam API returned non-200 status: %s", response.status_code
                )
                return None
        except Exception as e:
            logger.warning("Sarvam API request failed: %s", e)
            return None

# --- Main Logic ---
class IndicTranscriber:
    def __init__(self):
        self.audio = AudioStream()
        self.client = SarvamClient()
        self.filter = DistressFilter() # Initialize the filter
        self.running = False
        self.executor = ThreadPoolExecutor(max_workers=3) # Allow overlapping requests

    def process_audio_buffer(self):
        chunk_samples = int(Config.SAMPLE_RATE * Config.CHUNK_DURATION_S)
        step_samples = int(Config.SAMPLE_RATE * Config.STEP_DURATION_S)
        
        buffer_data = []
        
        while self.running:
            try:
                # Consume all available audio from queue to catch up
                while not self.audio.queue.empty():
                    data = self.audio.queue.get_nowait()
                    buffer_data.extend(data.flatten())
                
                # Check if we have enough for a chunk
                if len(buffer_data) >= chunk_samples:
                    # Extract current window
                    chunk = np.array(buffer_data[:chunk_samples], dtype='float32')
                    
                    # Slide window
                    buffer_data = buffer_data[step_samples:]
                    
                    # Submit to thread pool (don't block)
                    self.executor.submit(self._process_chunk, chunk)
                    
                else:
                    time.sleep(0.05)
            except Exception:
                time.sleep(0.05)

    def _process_chunk(self, chunk):
        # Normalize
        max_val = np.max(np.abs(chunk))
        if max_val > 0: chunk = chunk / max_val
        
        # Convert to WAV
        wav_io = io.BytesIO()
        chunk_int16 = (chunk * 32767).astype(np.int16)
        wavfile.write(wav_io, Config.SAMPLE_RATE, chunk_int16)
        
        # Send
        self._send_to_api(wav_io.getvalue())

    def _send_to_api(self, wav_bytes):
        result = self.client.transcribe(wav_bytes)
        if result:
            transcript = result.get("transcript", "").strip()
            language = result.get("language_code", "unknown")
            
            if transcript:
                # Analyze using Distress Filter
                analysis = self.filter.detect_distress(transcript, language)
                
                if analysis["distress"]:
                    # RED ALERT output
                    print(f"\n{'='*40}")
                    print(f"🚨 DISTRESS DETECTED (Conf: {analysis['confidence']})")
                    print(f"🗣️  Text: {transcript}")
                    print(f"🔍 Reasons: {', '.join(analysis['reason'])}")
                    print(f"{'='*40}\n")
                else:
                    # Standard output
                    print(f">> {transcript}", flush=True)

    def start(self):
        self.running = True
        self.audio.start()
        threading.Thread(target=self.process_audio_buffer, daemon=True).start()
        
        try:
            while self.running:
                time.sleep(1)
        except KeyboardInterrupt:
            self.stop()

    def stop(self):
        self.running = False
        self.executor.shutdown(wait=False)
        self.audio.stop()
        sys.exit(0)

if __name__ == "__main__":
    IndicTranscriber().start()
