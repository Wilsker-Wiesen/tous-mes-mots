"""Französische Aufnahmen mit Piper (Stimme siwis), aufgerufen von scripts/audio.ts.

Liest je Zeile ein JSON-Objekt {"text": ..., "out": ...} von stdin, schreibt eine WAV-Datei auf -22 LUFS
und meldet je Zeile "ok" oder "fehler: ..." auf stdout. Braucht piper-tts, numpy und pyloudnorm
(vorhanden in ~/Developer/EQT/.venv).
"""
import io
import json
import sys
import wave

import numpy as np
from piper import PiperVoice

ZIEL_LUFS = -22.0
SPITZE = 0.89  # höchstens -1 dBFS


def lautheit(x: np.ndarray, sr: int) -> np.ndarray:
    f = x.astype(np.float64) / 32768
    try:
        import pyloudnorm as pyln

        lufs = pyln.Meter(sr).integrated_loudness(f)
        g = 10 ** ((ZIEL_LUFS - lufs) / 20) if np.isfinite(lufs) else 1.0
    except ValueError:  # zu kurz für eine Messung
        g = 1.0
    y = f * g
    spitze = np.abs(y).max() if y.size else 0
    if spitze > SPITZE:
        y *= SPITZE / spitze
    return (y * 32767).astype(np.int16)


def main() -> None:
    stimme = PiperVoice.load(sys.argv[1])
    for zeile in sys.stdin:
        if not zeile.strip():
            continue
        auftrag = json.loads(zeile)
        try:
            text = auftrag["text"].replace("’", "'").replace("«", "").replace("»", "")
            buf = io.BytesIO()
            with wave.open(buf, "wb") as w:
                stimme.synthesize_wav(text, w)
            buf.seek(0)
            with wave.open(buf) as w:
                sr = w.getframerate()
                x = np.frombuffer(w.readframes(w.getnframes()), np.int16)
            with wave.open(auftrag["out"], "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(sr)
                w.writeframes(lautheit(x, sr).tobytes())
            print("ok", flush=True)
        except Exception as err:  # noqa: BLE001 – Fehler zurückmelden, nicht abbrechen
            print(f"fehler: {err}", flush=True)


if __name__ == "__main__":
    main()
