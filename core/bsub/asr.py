# -*- coding: utf-8 -*-
"""ASR wrapper (faster-whisper) + selection re-recognition (per-cue / range)."""
import os

import numpy as np

from . import asr_env
from .media import ensure_wav, read_wav

DEFAULT_MODEL = "large-v3"


def _import_whisper():
    asr_env.prepend()
    from faster_whisper import WhisperModel
    return WhisperModel


_MODEL_CACHE = {}


def load_model(model=DEFAULT_MODEL, device="auto", compute_type=None):
    """Load (or return the already-loaded) Whisper model — cached per process.

    The resident sidecar keeps one model in memory, so relisten/transcribe no longer
    pay the ~13 s load every call.  Only one model is kept (CT2 models are large).
    """
    if device in (None, "", "auto"):
        device = "cuda"
        compute_type = compute_type or "int8"
    ct = compute_type or "int8"
    key = (model, device, ct)
    hit = _MODEL_CACHE.get(key)
    if hit is not None:
        return hit
    WhisperModel = _import_whisper()
    try:
        m = WhisperModel(model, device=device, compute_type=ct)
    except Exception:
        if device == "cuda":
            key = (model, "cpu", ct)
            hit = _MODEL_CACHE.get(key)
            if hit is not None:
                return hit
            m = WhisperModel(model, device="cpu", compute_type="int8")
        else:
            raise
    _MODEL_CACHE.clear()
    _MODEL_CACHE[key] = m
    return m


def transcribe(pcm, sr, model_obj, language="ja", beam_size=5, vad=True,
               hotwords=None, initial_prompt=None, word_timestamps=True,
               start_ms=None, end_ms=None, offset_ms=0):
    """Transcribe a PCM float32 mono array; returns segments with ms times (relative + offset_ms)."""
    a = 0 if start_ms is None else max(0, int(start_ms * sr // 1000))
    b = len(pcm) if end_ms is None else min(len(pcm), int(end_ms * sr // 1000))
    chunk = pcm[a:b]
    if len(chunk) < sr // 5:
        return []
    if isinstance(hotwords, (list, tuple)):
        hotwords = " ".join(str(x) for x in hotwords if x)
    segs, _info = model_obj.transcribe(
        chunk, language=language, beam_size=beam_size, vad_filter=vad,
        condition_on_previous_text=False, temperature=0.0,
        word_timestamps=word_timestamps,
        hotwords=hotwords or None,
        initial_prompt=initial_prompt or None,
    )
    out = []
    for s in segs:
        words = []
        for w in (s.words or []):
            if (w.word or "").strip():
                words.append({
                    "w": w.word.strip(),
                    "s": int(round(offset_ms + w.start * 1000)),
                    "e": int(round(offset_ms + w.end * 1000)),
                    "p": round(float(w.probability), 3),
                })
        out.append({
            "start": int(round(offset_ms + s.start * 1000)),
            "end": int(round(offset_ms + s.end * 1000)),
            "text": (s.text or "").strip(),
            "words": words,
        })
    return out


def transcribe_media(media, audio_track=0, model=DEFAULT_MODEL, language="ja",
                     hotwords=None, with_words=True, recipe="raw"):
    if (recipe or "raw") == "vocals":
        raise ValueError("recipe 'vocals' (Demucs) 目前只用于选区重听 relisten；整集转写请用 raw / denoise 等。")
    wav = ensure_wav(media, audio_track, recipe=recipe)
    pcm, sr = read_wav(wav)
    m = load_model(model)
    segs = transcribe(pcm, sr, m, language=language, hotwords=hotwords, word_timestamps=with_words)
    return {"language": language, "model": model, "recipe": recipe, "segments": segs}


def _confidence(segs):
    ps = [w["p"] for s in segs for w in s.get("words", [])]
    if ps:
        return round(float(sum(ps) / len(ps)), 3)
    if not segs:
        return 0.0
    return 0.5


def relisten(project, ids, mode="per-cue", model=DEFAULT_MODEL, language=None,
             padding_ms=350, hotwords=None, track_id="main", recipe="raw"):
    """Re-recognize selected segments.

    per-cue: each segment's [start-pad, end+pad] is transcribed on its own.
    range:   contiguous selection transcribed as one audio chunk; words are
             re-distributed to segments by word midpoint time.
    """
    t = None
    for tr in project.get("tracks", []):
        if tr["id"] == track_id:
            t = tr
            break
    if t is None:
        raise ValueError("track not found: %s" % track_id)
    media = project["media"]["path"]
    track_no = project["media"].get("audioTrack", 0)
    lang = language or t.get("language") or project.get("asr", {}).get("language") or "ja"
    m = load_model(model)
    segs = {s["id"]: s for s in t.get("segments", [])}
    sel = [segs[i] for i in ids if i in segs]
    sel.sort(key=lambda s: s["start"])
    if not sel:
        return []
    is_vocals = (recipe or "raw") == "vocals"
    if not is_vocals:
        wav = ensure_wav(media, track_no, recipe=recipe)
        pcm_all, sr_all = read_wav(wav)

    def run_window(a, b):
        """Transcribe an absolute window [a,b) -> segments with absolute times."""
        if is_vocals:
            from .media import vocals_window
            wp = vocals_window(media, track_no, int(a), int(b))
            pp, ss = read_wav(wp)
            return transcribe(pp, ss, m, language=lang, hotwords=hotwords,
                              start_ms=None, end_ms=None, offset_ms=int(a))
        return transcribe(pcm_all, sr_all, m, language=lang, hotwords=hotwords,
                          start_ms=a, end_ms=b, offset_ms=a)

    results = []
    if mode == "range":
        a = max(0, sel[0]["start"] - padding_ms)
        b = sel[-1]["end"] + padding_ms
        if not is_vocals:
            b = min(len(pcm_all) * 1000 // sr_all, b)
        out = run_window(a, b)
        words = [w for s in out for w in s.get("words", [])]
        for s in sel:
            ws = [w for w in words if s["start"] <= (w["s"] + w["e"]) / 2 < s["end"]]
            sep = " " if (lang or "").lower().startswith("en") else ""
            text = sep.join(w["w"].strip() for w in ws).strip()
            results.append({
                "id": s["id"], "action": "range", "newText": text,
                "words": ws, "confidence": round(sum(w["p"] for w in ws) / len(ws), 3) if ws else 0.0,
            })
    else:
        for s in sel:
            a = max(0, s["start"] - padding_ms)
            b = s["end"] + padding_ms
            out = run_window(a, b)
            text = " ".join(x["text"] for x in out).strip()
            words = [w for x in out for w in x.get("words", [])]
            results.append({
                "id": s["id"], "action": "per-cue", "newText": text,
                "words": words, "confidence": _confidence(out),
            })
    return results
