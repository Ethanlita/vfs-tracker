"""Create two synthetic takes with identical speech, apart from one quieter ending."""
import math
from pathlib import Path
import struct
import subprocess
import wave

out = Path("audio-check")
out.mkdir(exist_ok=True)
raw = out / "source.wav"
subprocess.run(["espeak-ng", "-v", "cmn", "-s", "155", "-w", str(raw), "我把地图递给你。"], check=True)
with wave.open(str(raw), "rb") as handle:
    assert handle.getnchannels() == 1 and handle.getsampwidth() == 2
    rate = handle.getframerate()
    samples = [s[0] for s in struct.iter_unpack("<h", handle.readframes(handle.getnframes()))]
threshold = max(abs(s) for s in samples) * 0.025
last = max(i for i, s in enumerate(samples) if abs(s) > threshold) + 1
end = min(len(samples), last + rate // 7)
original = samples[:end]
span = min(int(0.42 * rate), last)
start = last - span
soft = original.copy()
for i in range(start, end):
    fraction = min(1, (i - start) / max(1, int(0.12 * rate)))
    soft[i] = round(soft[i] * 10 ** (-18 * fraction / 20))
for name, data in (("A", soft), ("B", original)):
    with wave.open(str(out / (name + ".wav")), "wb") as handle:
        handle.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        handle.writeframes(struct.pack("<" + "h" * len(data), *data))
print("Synthetic reference: A fades to -18 dB at the ending; B retains the original level.")

# Compare equal windows in the saved PCM clips, within the same recording level.
import json
levels = {}
for name in ("A", "B"):
    with wave.open(str(out / (name + ".wav")), "rb") as handle:
        values = [s[0] for s in struct.iter_unpack("<h", handle.readframes(handle.getnframes()))]
    window = values[max(0, last - rate // 4):last]
    levels[name] = 10 * math.log10(sum(x * x for x in window) / len(window) / 32768 ** 2)
metrics = {"target": "我把地图递给你，句尾的你", "window_ms": 250,
           "a_minus_b_tail_rms_db": round(levels["A"] - levels["B"], 1),
           "same_capture": True, "duration_difference_ms": 0, "user_preference": "unknown"}
(out / "measurements.json").write_text(json.dumps(metrics, ensure_ascii=False), encoding="utf-8")
print("Measured A minus B at the ending (dB):", metrics["a_minus_b_tail_rms_db"])
