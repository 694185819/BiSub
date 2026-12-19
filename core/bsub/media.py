# -*- coding: utf-8 -*-
"""Media helpers: probe, decode to 16k mono WAV, waveform peaks."""
import hashlib
import json
import os
import subprocess
import wave

import numpy as np


def ffmpeg_exe():
    return os.environ.get("BSUB_FFMPEG", "ffmpeg")


def ffprobe_exe():
    return os.environ.get("BSUB_FFPROBE", "ffprobe")


def _run(cmd, timeout=None):
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if p.returncode != 0:
        raise RuntimeError("command failed (%d): %s\n%s" % (p.returncode, " ".join(cmd), p.stderr.decode("utf-8", "replace")[-800:]))
    return p.stdout


def probe(media):
    out = _run([ffprobe_exe(), "-v", "error", "-print_format", "json", "-show_format", "-show_streams", media])
    d = json.loads(out.decode("utf-8", "replace"))
    fmt = d.get("format", {})
    audio = []
    video = []
    for s in d.get("streams", []):
        if s.get("codec_type") == "audio":
            audio.append({
                "index": s.get("index"),
                "codec": s.get("codec_name"),
                "channels": s.get("channels"),
                "layout": s.get("channel_layout"),
                "sampleRate": s.get("sample_rate"),
                "language": (s.get("tags") or {}).get("language"),
            })
        elif s.get("codec_type") == "video":
            video.append({"index": s.get("index"), "codec": s.get("codec_name"),
                          "width": s.get("width"), "height": s.get("height")})
    return {
        "path": media,
        "duration": int(round(float(fmt.get("duration", 0)) * 1000)),
        "size": int(fmt.get("size", 0)),
        "audio": audio,
        "video": video,
    }


def cache_key(media, audio_track=0):
    st = os.stat(media)
    raw = "%s|%d|%d|%d" % (os.path.abspath(media), st.st_size, int(st.st_mtime), audio_track)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def cache_dir():
    d = os.environ.get("BSUB_CACHE") or os.path.join(os.path.expanduser("~"), ".bsub", "cache")
    os.makedirs(d, exist_ok=True)
    return d


def ensure_wav(media, audio_track=0, sr=16000):
    """Decode the selected audio stream to 16k mono s16 WAV (cached) and return its path."""
    key = cache_key(media, audio_track)
    out = os.path.join(cache_dir(), "a%d_%s_%dk.wav" % (audio_track, key, sr // 1000))
    if os.path.exists(out) and os.path.getsize(out) > 1000:
        return out
    tmp = out + ".part.wav"
    _run([ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y", "-i", media,
          "-map", "0:a:%d" % audio_track, "-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", tmp])
    os.replace(tmp, out)
    return out


def read_wav(path):
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        n = w.getnframes()
        pcm = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float32) / 32768.0
    return pcm, sr


def peaks(media, audio_track=0, hz=20):
    """Compute waveform peaks at `hz` buckets per second: list of floats in [0,1]."""
    wav = ensure_wav(media, audio_track)
    pcm, sr = read_wav(wav)
    duration = len(pcm) / float(sr)
    bucket = max(1, int(round(sr / float(hz))))
    n = (len(pcm) + bucket - 1) // bucket
    pad = n * bucket - len(pcm)
    if pad:
        pcm = np.concatenate([pcm, np.zeros(pad, dtype=np.float32)])
    arr = np.abs(pcm).reshape(n, bucket).max(axis=1)
    return {"hz": hz, "duration": int(round(duration * 1000)), "peaks": [round(float(x), 3) for x in arr]}
