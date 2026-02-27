"""
listener.py — EchoSafe Terminal Audio Processor
Run this in a terminal BEFORE opening the browser.
It captures your mic, sends to Sarvam AI, and when distress is
detected it signals the website via the local EchoSafe server.

Usage:
    source venv/bin/activate
    python3 listener.py
"""

import os
import io
import sys
import time
import queue
import logging
import threading
import requests
import numpy as np
from scipy.io import wavfile
from concurrent.futures import ThreadPoolExecutor

try:
    from rapidfuzz import process, fuzz
except ImportError:
    os.system("pip install rapidfuzz")
    from rapidfuzz import process, fuzz

# ------------------------------------------------------------------ #
# Config
# ------------------------------------------------------------------ #
SAMPLE_RATE        = 16000
CHUNK_DURATION_S   = 2.5
STEP_DURATION_S    = 1.0
SARVAM_API_URL     = "https://api.sarvam.ai/speech-to-text"
SARVAM_API_KEY     = os.getenv("SARVAM_API_KEY", "sk_k5kowguq_C4ZX2Fp1SGfdnUgr31et4IXV")
SERVER_URL         = "http://localhost:8000"   # local EchoSafe relay server
ALERT_ON_HITS      = 2
ALERT_WINDOW_SEC   = 12
CONFIDENCE_THRESH  = 0.65
FUZZY_THRESH       = 78

# ------------------------------------------------------------------ #
# Logging
# ------------------------------------------------------------------ #
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s",
    handlers=[logging.StreamHandler(sys.stdout)],
)
log = logging.getLogger("EchoSafe-Listener")

# ------------------------------------------------------------------ #
# Distress Filter  (same logic as transcribe.py)
# ------------------------------------------------------------------ #
DISTRESS_WORDS = {
    "en":  ["help", "emergency", "save me", "please help", "danger", "police", "ambulance", "hurt", "pain", "stop"],
    "hi":  ["मदद", "बचाओ", "पुलिस", "दर्द", "खतरा"],
    "bn":  ["সাহায্য", "বাঁচাও", "পুলিশ", "বিপদ"],
    "te":  ["సహాయం", "రక్షించండి", "కాపాడండి", "ఆపద"],
    "ta":  ["உதவி", "காப்பாற்று", "ஆபத்து", "வலி"],
    "mr":  ["मदत", "वाचवा", "धोका", "पोलीस"],
    "kn":  ["ಸಹಾಯ", "ಉಳಿಸಿ", "ಅಪಾಯ", "ರಕ್ಷಿಸಿ"],
    "ml":  ["സഹായം", "രക്ഷിക്കൂ", "അപകടം"],
    "pa":  ["ਮਦਦ", "ਬਚਾਓ", "ਖਤਰਾ", "ਪੁਲਿਸ"],
    "ur":  ["مدد", "بچاؤ", "خطرہ", "پولیس"],
    "ne":  ["मद्दत", "बचाउ", "खतरा"],
}
SEMANTIC_PATTERNS = [
    "don't leave me", "dont leave me", "hurting me", "hurt me",
    "cant breathe", "can't breathe", "im scared", "i'm scared",
    "please stop", "pls stop", "im trapped", "i'm trapped",
    "get off me", "leave me alone", "call 911", "call 100", "call 112",
]
NEGATIVE_CTX = ["movie", "song", "film", "story", "joke", "acting", "scene", "drama", "lyrics"]

ALL_KEYWORDS = {w.lower() for words in DISTRESS_WORDS.values() for w in words}


def _norm(text: str) -> str:
    return text.lower().strip().replace("!", "").replace(".", "").replace(",", "").replace("?", "")


def detect_distress(text: str, lang: str = None) -> dict:
    if not text or len(text) < 2:
        return {"distress": False, "confidence": 0.0, "reasons": []}
    norm    = _norm(text)
    words   = norm.split()
    score   = 0.0
    reasons = []

    # Negative filter
    for neg in NEGATIVE_CTX:
        if neg in norm:
            return {"distress": False, "confidence": 0.0, "reasons": ["negative context"]}

    # L1: language-specific keyword
    if lang and lang in DISTRESS_WORDS:
        for kw in DISTRESS_WORDS[lang]:
            if kw.lower() in norm:
                score += 0.6
                reasons.append(f"keyword ({lang}): {kw}")

    # L1b: global keyword fallback
    if not any("keyword" in r for r in reasons):
        for kw in ALL_KEYWORDS:
            if kw in norm:
                score += 0.5
                reasons.append(f"global: {kw}")
                break

    # L2: fuzzy match
    if score < 0.8:
        match = process.extractOne(norm, ALL_KEYWORDS, scorer=fuzz.partial_ratio)
        if match:
            word, fscore, _ = match
            if fscore >= FUZZY_THRESH:
                score += 0.4
                reasons.append(f"fuzzy: {word} ({fscore}%)")

    # L3: repetition
    for i in range(len(words) - 1):
        if fuzz.ratio(words[i], words[i + 1]) > 85:
            score += 0.2
            reasons.append(f"repetition: {words[i]}")
            break

    # L4: semantic
    for pat in SEMANTIC_PATTERNS:
        if pat in norm:
            score += 0.8
            reasons.append(f"semantic: {pat}")

    score = min(1.0, score)
    return {
        "distress":   score >= CONFIDENCE_THRESH,
        "confidence": round(score, 2),
        "reasons":    reasons,
    }


# ------------------------------------------------------------------ #
# Sarvam client
# ------------------------------------------------------------------ #
_session = requests.Session()


def transcribe_wav(wav_bytes: bytes) -> tuple[str, str]:
    """Returns (transcript, language_code). Both empty string on failure."""
    try:
        resp = _session.post(
            SARVAM_API_URL,
            headers={"api-subscription-key": SARVAM_API_KEY},
            files={"file": ("audio.wav", wav_bytes, "audio/wav")},
            data={"model": "saarika:v2.5"},
            timeout=5,
        )
        if resp.status_code == 200:
            j = resp.json()
            return j.get("transcript", ""), j.get("language_code", "en")
        log.warning("Sarvam %d: %s", resp.status_code, resp.text[:120])
    except Exception as e:
        log.warning("Sarvam error: %s", e)
    return "", ""


# ------------------------------------------------------------------ #
# Alert state
# ------------------------------------------------------------------ #
_hit_times:  list[float] = []

def _signal_server(keyword: str, confidence: float):
    """Tell the browser (via local server) that distress was confirmed."""
    try:
        resp = requests.post(
            f"{SERVER_URL}/trigger-distress",
            json={"keyword": keyword, "confidence": confidence},
            timeout=3,
        )
        if resp.status_code == 200:
            log.info("✅ Server notified — browser will switch to camera mode")
        else:
            log.warning("Server returned %d", resp.status_code)
    except Exception as e:
        log.error("Could not reach server: %s", e)


def _check_alert(keyword: str, confidence: float):
    global _hit_times
    now = time.time()
    _hit_times.append(now)
    _hit_times = [t for t in _hit_times if now - t <= ALERT_WINDOW_SEC]
    hits = len(_hit_times)
    log.info("  Distress hit %d/%d (kw: %s)", hits, ALERT_ON_HITS, keyword)
    if hits >= ALERT_ON_HITS:
        print(f"\n{'='*50}")
        print(f"🚨 DISTRESS CONFIRMED  |  keyword: '{keyword}'  |  conf: {confidence}")
        print(f"{'='*50}\n")
        _signal_server(keyword, confidence)
        # Clear hits so it requires another 2 hits to trigger *again*
        _hit_times.clear()


# ------------------------------------------------------------------ #
# Audio capture + processing
# ------------------------------------------------------------------ #
_audio_queue: queue.Queue = queue.Queue()
_executor = ThreadPoolExecutor(max_workers=3)


def _mic_callback(indata, frames, time_info, status):
    _audio_queue.put(indata.copy())


def _process_chunk(chunk: np.ndarray):
    # Normalise
    mx = np.max(np.abs(chunk))
    if mx > 0:
        chunk = chunk / mx

    # To WAV bytes
    buf = io.BytesIO()
    wavfile.write(buf, SAMPLE_RATE, (chunk * 32767).astype(np.int16))
    wav_bytes = buf.getvalue()

    transcript, lang = transcribe_wav(wav_bytes)
    if not transcript:
        return

    print(f"[{lang}] {transcript}", flush=True)

    analysis = detect_distress(transcript, lang)
    if analysis["distress"]:
        keyword = analysis["reasons"][0] if analysis["reasons"] else "distress"
        _check_alert(keyword, analysis["confidence"])


def _capture_loop():
    chunk_samples = int(SAMPLE_RATE * CHUNK_DURATION_S)
    step_samples  = int(SAMPLE_RATE * STEP_DURATION_S)
    buffer: list[float] = []

    while True:
        # Drain the queue
        try:
            while True:
                data = _audio_queue.get_nowait()
                buffer.extend(data.flatten())
        except queue.Empty:
            pass

        if len(buffer) >= chunk_samples:
            chunk = np.array(buffer[:chunk_samples], dtype="float32")
            buffer = buffer[step_samples:]
            _executor.submit(_process_chunk, chunk)
        else:
            time.sleep(0.05)


# ------------------------------------------------------------------ #
# Entry point
# ------------------------------------------------------------------ #
def main():
    try:
        import sounddevice as sd
    except ImportError:
        log.critical("Install sounddevice: pip install sounddevice")
        sys.exit(1)

    print("\n" + "="*50)
    print("  EchoSafe Listener — terminal audio mode")
    print("  Speak to the microphone in any language.")
    print("  Distress keywords will trigger the website.")
    print("="*50 + "\n")

    threading.Thread(target=_capture_loop, daemon=True).start()

    with sd.InputStream(
        samplerate=SAMPLE_RATE,
        channels=1,
        callback=_mic_callback,
        dtype="float32",
        blocksize=int(SAMPLE_RATE * 0.1),
    ):
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            print("\nStopped.")


if __name__ == "__main__":
    main()
