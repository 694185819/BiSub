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


RECIPES = {
    "raw": None,
    "loudnorm": "loudnorm=I=-16:TP=-1.5:LRA=11",
    "denoise": "highpass=f=80,afftdn=nf=-25",
    "loudnorm+denoise": "highpass=f=80,afftdn=nf=-25,loudnorm=I=-16:TP=-1.5:LRA=11",
    # 5.1 sources: take the centre channel (dialog) only: FL,FR,FC,LFE,BL,BR -> c2
    "center": "pan=mono|c0=c2",
}


def ensure_wav(media, audio_track=0, sr=16000, recipe="raw"):
    """Decode the selected audio stream to 16k mono s16 WAV (cached) and return its path.

    recipe: raw | loudnorm | denoise | loudnorm+denoise (FFmpeg audio filter chain).
    """
    recipe = recipe or "raw"
    if recipe not in RECIPES:
        raise ValueError("unknown recipe: %s" % recipe)
    key = cache_key(media, audio_track)
    tag = "" if recipe == "raw" else "_" + recipe.replace("+", "-")
    out = os.path.join(cache_dir(), "a%d_%s%s_%dk.wav" % (audio_track, key, tag, sr // 1000))
    if os.path.exists(out) and os.path.getsize(out) > 1000:
        return out
    tmp = out + ".part.wav"
    cmd = [ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y", "-i", media,
           "-map", "0:a:%d" % audio_track]
    if RECIPES[recipe]:
        cmd += ["-af", RECIPES[recipe]]
    cmd += ["-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", tmp]
    _run(cmd)
    os.replace(tmp, out)
    return out


def read_wav(path):
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        n = w.getnframes()
        pcm = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float32) / 32768.0
    return pcm, sr


def proxy(media, audio_track=0, video_track=0):
    """Make a Chromium-playable MP4 proxy (stream copy first, transcode fallback). Cached."""
    key = cache_key(media, audio_track)
    out = os.path.join(cache_dir(), "proxy_%s.mp4" % key)
    if os.path.exists(out) and os.path.getsize(out) > 1000:
        return out
    tmp = out + ".part.mp4"
    base = [ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y", "-i", media,
            "-map", "0:v:%d" % video_track, "-map", "0:a:%d" % audio_track]
    tails = ["-movflags", "+faststart", "-f", "mp4", tmp]
    try:
        _run(base + ["-c:v", "copy", "-c:a", "aac", "-b:a", "160k"] + tails)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        _run(base + ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                     "-vf", "scale='min(1280,iw)':-2", "-c:a", "aac", "-b:a", "160k"] + tails)
    os.replace(tmp, out)
    return out


def vocals_window(media, audio_track=0, start_ms=0, end_ms=None, sr=16000, model="htdemucs"):
    """Demucs vocal separation for one audio window -> 16k mono wav (cached by window).

    Used by relisten(recipe='vocals'): the dialogue track is first separated from music/SFX.
    Requires the `demucs` package (torch); the first call also downloads the model.
    """
    import sys
    key = cache_key(media, audio_track)
    if end_ms is None:
        end_ms = probe(media)["duration"]
    start_ms = max(0, int(start_ms))
    end_ms = int(end_ms)
    out = os.path.join(cache_dir(), "voc_%s_%d_%d_%dk.wav" % (key[:10], start_ms, end_ms, sr // 1000))
    if os.path.exists(out) and os.path.getsize(out) > 1000:
        return out
    tmpdir = os.path.join(cache_dir(), "voc_%s_%d_%d" % (key[:10], start_ms, end_ms))
    os.makedirs(tmpdir, exist_ok=True)
    src = os.path.join(tmpdir, "in.wav")
    _run([ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y",
          "-ss", "%.3f" % (start_ms / 1000.0), "-t", "%.3f" % ((end_ms - start_ms) / 1000.0),
          "-i", media, "-map", "0:a:%d" % audio_track, "-ac", "2", "-ar", "44100",
          "-c:a", "pcm_s16le", src])
    p = subprocess.run([sys.executable, "-m", "demucs", "--two-stems=vocals", "-n", model,
                        "-o", tmpdir, src], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if p.returncode != 0:
        raise RuntimeError("demucs failed: " + p.stderr.decode("utf-8", "replace")[-800:])
    voc = os.path.join(tmpdir, model, "in", "vocals.wav")
    if not os.path.exists(voc):
        raise RuntimeError("demucs produced no vocals.wav")
    _run([ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y", "-i", voc,
          "-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", out])
    return out


def spectrogram(media, audio_track=0, start_ms=0, end_ms=None, cols=720, bands=48):
    """Low-res log-frequency spectrogram for the UI (dB-normalised 0..99 per cell).

    Returns {"cols", "bands", "data": data[col][band]} with band 0 = lowest frequency.
    """
    wav = ensure_wav(media, audio_track)
    pcm, sr = read_wav(wav)
    a = max(0, int(start_ms * sr / 1000.0))
    b = min(len(pcm), int(end_ms * sr / 1000.0)) if end_ms else len(pcm)
    chunk = pcm[a:b]
    if len(chunk) < 512:
        return {"cols": 0, "bands": bands, "data": []}
    n_fft = 1024 if sr >= 16000 else 512
    padn = n_fft // 2
    padded = np.concatenate([np.zeros(padn, dtype=np.float32), chunk, np.zeros(padn, dtype=np.float32)])
    centers = ((np.arange(cols) + 0.5) / cols * len(chunk)).astype(np.int64)
    idx = centers[:, None] + np.arange(n_fft)[None, :]
    frames = padded[idx]
    win = np.hanning(n_fft).astype(np.float32)
    spec = np.abs(np.fft.rfft(frames * win, axis=1))
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    hi = min(sr / 2.0 * 0.95, 7500.0)
    edges = np.geomspace(50.0, hi, bands + 1)
    out = np.zeros((cols, bands), dtype=np.float32)
    for k in range(bands):
        m = (freqs >= edges[k]) & (freqs < edges[k + 1])
        if not m.any():
            m = np.zeros(len(freqs), dtype=bool)
            m[int(np.argmin(np.abs(freqs - 0.5 * (edges[k] + edges[k + 1]))))] = True
        out[:, k] = spec[:, m].max(axis=1)
    db = 20 * np.log10(out + 1e-5)
    top = float(np.percentile(db, 99.5)) if db.size else 0.0
    db = np.clip((db - (top - 55.0)) / 55.0, 0.0, 1.0)
    return {"cols": int(cols), "bands": int(bands), "data": np.round(db * 99).astype(np.uint8).tolist()}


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
