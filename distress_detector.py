"""
EchoSafe Distress Detector
==========================
No initial_prompt — let Whisper transcribe honestly, then match strictly.
Two independent confirmations required before alerting.
"""

import sounddevice as sd
import numpy as np
import queue
import time
import re
import threading
from faster_whisper import WhisperModel
from rapidfuzz import fuzz

# ──────────────────────────── CONFIG ────────────────────────────

SAMPLE_RATE       = 16000
CHUNK_SEC         = 2

# Energy gate — chunks below this are skipped (pure silence).
# Watch the nrg= values in output and set this just above your background noise.
ENERGY_THRESHOLD  = 0.01

# Fuzzy match score to consider a phrase as distress.
# Higher = fewer false positives but may miss slurred/accented speech.
MATCH_THRESHOLD   = 88

# Minimum Whisper confidence to even attempt matching.
# -0.5 is reasonably confident. -1.0+ is very uncertain — raise if too many FPs.
MIN_CONFIDENCE    = -0.6

# Require this many hits within ALERT_WINDOW_SEC to fire alert.
# 2 = must hear distress twice — eliminates almost all FPs.
ALERT_ON_HITS     = 2
ALERT_WINDOW_SEC  = 6

MODEL_SIZE        = "tiny"

# Languages tried in order. Early exit on confident result (logprob > -0.3).
LANGUAGES         = ["hi", "en", "ta", "te", "ur", "bn", "ml"]

# ──────────────────────────── DISTRESS KEYWORDS ─────────────────

DISTRESS_KEYWORDS = [
    # English
    "help", "help me", "save me", "please help",
    # Hindi roman
    "bachao", "mujhe bachao", "bachao mujhe",
    "madad", "madad karo", "madad chahiye", "bacha lo",
    # Hindi devanagari
    "बचाओ", "मुझे बचाओ", "मदद", "मदद करो",
    # Tamil roman
    "kaapattungal", "udavi", "udavi seyyungal",
    # Tamil
    "காப்பாற்றுங்கள்", "உதவி",
    # Telugu roman
    "sahayam", "sahayam cheyandi", "nanu bachandi",
    # Telugu
    "సహాయం", "సహాయం చేయండి",
    # Urdu
    "مدد", "بچاؤ", "مجھے بچاؤ",
    # Bengali roman
    "amare bachao",
    # Malayalam roman
    "raksikkuka", "sahayikkuka",
    # Marathi roman
    "mala vachava", "madad kara",
]

# Words that commonly cause false positives — block them even if they fuzzy-match.
# Add any word you keep seeing misdetected here.
FP_BLOCKLIST = {
    "backend", "broken", "bacon", "baton", "beckon", "beacon",
    "madame", "model", "medal", "metal", "modal",
    "helped", "helper", "helpful", "helping",
}

# ──────────────────────────── GLOBALS ───────────────────────────

audio_q    = queue.Queue()
infer_q    = queue.Queue(maxsize=2)
detections = []   # timestamps of confirmed hits

print("Loading Whisper model...")
model = WhisperModel(MODEL_SIZE, compute_type="int8", num_workers=1)
print(f"Model '{MODEL_SIZE}' loaded.\n")


# ──────────────────────────── MATCHING ──────────────────────────

def normalize(text: str) -> str:
    text = text.lower().strip()
    text = re.sub(r'[^\w\s]', '', text, flags=re.UNICODE)
    text = re.sub(r'\s+', ' ', text)
    return text


def is_blocklisted(text: str) -> bool:
    words = set(normalize(text).split())
    return bool(words & FP_BLOCKLIST)


def is_distress(text: str) -> tuple[bool, str, int]:
    """Returns (matched, best_keyword, score)."""
    norm = normalize(text)
    if not norm or len(norm) < 3:
        return False, "", 0

    # Block known false-positive words before fuzzy matching
    if is_blocklisted(norm):
        return False, "", 0

    best_score = 0
    best_kw    = ""
    for kw in DISTRESS_KEYWORDS:
        score = fuzz.token_set_ratio(norm, normalize(kw))
        if score > best_score:
            best_score = score
            best_kw    = kw

    return best_score >= MATCH_THRESHOLD, best_kw, best_score


# ──────────────────────────── ALERT ─────────────────────────────

def fire_alert(text: str, keyword: str, score: int, lang: str):
    def _do():
        ts = time.strftime("%H:%M:%S")
        print("\n" + "!" * 45)
        print("  🚨  DISTRESS DETECTED")
        print(f"  Time    : {ts}")
        print(f"  Heard   : {text}")
        print(f"  Matched : '{keyword}'  (score {score:.0f})")
        print(f"  Lang    : {lang}")
        print("!" * 45 + "\n")
        # ← plug in SMS / GPIO / HTTP alert here
    threading.Thread(target=_do, daemon=True).start()


# ──────────────────────────── TRANSCRIPTION ─────────────────────

def transcribe_best(audio: np.ndarray) -> list[tuple[str, float, str]]:
    """
    Try each language, return the highest-confidence result.
    No initial_prompt — unbiased transcription prevents forcing words
    like 'bachao' onto phonetically similar speech like 'backend'.
    """
    best_results = []
    best_conf    = -999.0

    for lang in LANGUAGES:
        try:
            segs, _ = model.transcribe(
                audio,
                language=lang,
                beam_size=1,
                best_of=1,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 300},
                without_timestamps=True,
                # No initial_prompt — critical for avoiding FPs
            )
            results = [(s.text.strip(), s.avg_logprob, lang)
                       for s in segs if s.text.strip()]
            if results:
                avg = sum(r[1] for r in results) / len(results)
                if avg > best_conf:
                    best_conf    = avg
                    best_results = results
                if avg > -0.3:   # confident — stop trying other languages
                    break
        except Exception as e:
            print(f"  [error lang={lang}: {e}]")

    return best_results


# ──────────────────────────── WORKER ────────────────────────────

def worker():
    while True:
        audio = infer_q.get()
        if audio is None:
            break

        results = transcribe_best(audio)
        if not results:
            continue

        for text, conf, lang in results:
            if not text:
                continue

            energy  = float(np.mean(np.abs(audio)))
            matched, kw, score = is_distress(text)

            # Print everything — use this to tune thresholds
            flag = "⚠️ " if matched else "   "
            print(f"{flag}[{lang}] conf={conf:.2f} nrg={energy:.4f} score={score:3.0f} | {text}")

            # Skip low-confidence results from matching
            if conf < MIN_CONFIDENCE:
                if matched:
                    print(f"    ↳ blocked (conf {conf:.2f} < {MIN_CONFIDENCE})")
                continue

            if matched:
                now = time.time()
                detections.append(now)
                detections[:] = [t for t in detections if now - t <= ALERT_WINDOW_SEC]

                hits = len(detections)
                print(f"    ↳ distress hit {hits}/{ALERT_ON_HITS} in window")

                if hits >= ALERT_ON_HITS:
                    fire_alert(text, kw, score, lang)
                    detections.clear()


# ──────────────────────────── AUDIO ─────────────────────────────

def audio_callback(indata, frames, cb_time, status):
    if status:
        print(f"[audio] {status}")
    audio_q.put(indata.copy())


def assembler():
    buf        = np.zeros((0, 1), dtype=np.float32)
    chunk_size = SAMPLE_RATE * CHUNK_SEC

    while True:
        buf = np.concatenate((buf, audio_q.get()))

        while len(buf) >= chunk_size:
            chunk  = buf[:chunk_size].flatten()
            buf    = buf[chunk_size:]
            energy = float(np.mean(np.abs(chunk)))

            if energy < ENERGY_THRESHOLD:
                continue   # silent — skip inference

            if infer_q.full():
                try:
                    infer_q.get_nowait()   # drop stale chunk
                except queue.Empty:
                    pass

            infer_q.put(chunk)


# ──────────────────────────── MAIN ──────────────────────────────

def main():
    threading.Thread(target=worker,    daemon=True).start()
    threading.Thread(target=assembler, daemon=True).start()

    print(f"  energy_gate   = {ENERGY_THRESHOLD}  (raise if background noise triggers chunks)")
    print(f"  match_thresh  = {MATCH_THRESHOLD}   (raise to reduce FPs, lower if missing detections)")
    print(f"  min_conf      = {MIN_CONFIDENCE}   (raise to reject uncertain transcriptions)")
    print(f"  alert_on      = {ALERT_ON_HITS} hit(s) in {ALERT_WINDOW_SEC}s window")
    print(f"  languages     = {LANGUAGES}")
    print(f"  fp_blocklist  = {sorted(FP_BLOCKLIST)}")
    print("\nListening... (Ctrl+C to stop)\n")

    try:
        with sd.InputStream(samplerate=SAMPLE_RATE, channels=1,
                            dtype="float32", callback=audio_callback):
            while True:
                time.sleep(0.1)
    except KeyboardInterrupt:
        print("\nStopping.")
        infer_q.put(None)


if __name__ == "__main__":
    main()
