# -*- coding: utf-8 -*-
"""Command line interface used by the Electron app and for manual testing.

All commands print a single JSON document to stdout.
"""
import argparse
import json
import os
import sys

from . import ass as assmod
from . import project as projmod
from . import srt as srtmod
from .media import peaks as media_peaks
from .media import probe as media_probe
from .registry import load_registry, recommend

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def out(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.write("\n")


def _read_text(path):
    with open(path, "r", encoding="utf-8-sig", errors="replace") as f:
        return f.read()


def cmd_probe(a):
    out(media_probe(a.media))


def cmd_peaks(a):
    out(media_peaks(a.media, a.track, a.hz))


def cmd_models(a):
    reg = load_registry()
    models = reg.get("models", [])
    if a.lang:
        models = [m for m in models if a.lang in (m.get("langFit") or {})]
    out({"models": models, "recommend": recommend(a.lang) if a.lang else None})


def cmd_proxy(a):
    from .media import proxy
    p = proxy(a.media, a.track, a.video_track)
    out({"ok": True, "proxy": p})


def cmd_parse_sub(a):
    text = _read_text(a.file)
    ext = os.path.splitext(a.file)[1].lower()
    if ext in (".ass", ".ssa"):
        parsed = assmod.parse_ass(text)
        segs = [{"start": e["start"], "end": e["end"], "text": e["text"], "style": e["style"]} for e in parsed["events"]]
        out({"format": "ass", "styles": list(parsed["styles"].keys()), "segments": segs})
    else:
        segs = srtmod.parse_srt(text)
        out({"format": "srt", "segments": segs})


def cmd_transcribe(a):
    from .asr import transcribe_media
    res = transcribe_media(a.media, audio_track=a.track, model=a.model, language=a.lang,
                           hotwords=(a.hotwords.split(",") if a.hotwords else None))
    pr = media_probe(a.media)
    proj = projmod.new_project(a.media, duration=pr["duration"], language=a.lang, audio_track=a.track)
    t = projmod.track(proj, "main")
    t["language"] = a.lang
    for s in res["segments"]:
        t["segments"].append({
            "id": projmod.next_seg_id(proj, "m"),
            "start": s["start"], "end": s["end"], "text": s["text"], "words": s.get("words", []),
        })
    proj["asr"] = {"engine": "faster-whisper", "model": a.model, "language": a.lang,
                   "recipe": "raw", "hotwords": (a.hotwords.split(",") if a.hotwords else [])}
    projmod.save(proj, a.out)
    out({"ok": True, "out": a.out, "segments": len(t["segments"]), "project": proj})


def cmd_relisten(a):
    proj = projmod.load(a.project)
    ids = [x.strip() for x in a.ids.split(",") if x.strip()]
    from .asr import relisten
    res = relisten(proj, ids, mode=a.mode, model=a.model,
                   language=(a.lang or None), padding_ms=a.padding,
                   hotwords=(a.hotwords.split(",") if a.hotwords else None),
                   track_id=a.track_id)
    out({"ok": True, "results": res})


def cmd_export(a):
    proj = projmod.load(a.project)
    main = projmod.track(proj, "main")
    segs = [{"start": s["start"], "end": s["end"], "text": s.get("text", "")} for s in main["segments"]]
    if a.format == "srt":
        text = srtmod.emit_srt(segs)
    else:
        sec = None
        lang_main = (main.get("language") or "zh")
        lang_sec = "ja"
        if a.secondary:
            st = projmod.track(proj, a.secondary)
            if st:
                sec = [{"start": s["start"], "end": s["end"], "text": s.get("text", "")} for s in st["segments"]]
                lang_sec = (st.get("language") or "ja")
        text = assmod.build_ass(segs, sec, lang_main=lang_main, lang_secondary=lang_sec, title=a.title)
    with open(a.out, "w", encoding="utf-8-sig", newline="\n") as f:
        f.write(text)
    out({"ok": True, "out": a.out})


def main(argv=None):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    p = argparse.ArgumentParser(prog="bsub")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("probe"); sp.add_argument("media"); sp.set_defaults(fn=cmd_probe)
    sp = sub.add_parser("peaks"); sp.add_argument("media"); sp.add_argument("--track", type=int, default=0)
    sp.add_argument("--hz", type=int, default=20); sp.set_defaults(fn=cmd_peaks)
    sp = sub.add_parser("proxy"); sp.add_argument("media"); sp.add_argument("--track", type=int, default=0)
    sp.add_argument("--video-track", type=int, default=0); sp.set_defaults(fn=cmd_proxy)
    sp = sub.add_parser("models"); sp.add_argument("--lang", default=""); sp.set_defaults(fn=cmd_models)
    sp = sub.add_parser("parse-sub"); sp.add_argument("file"); sp.set_defaults(fn=cmd_parse_sub)
    sp = sub.add_parser("transcribe"); sp.add_argument("media"); sp.add_argument("--track", type=int, default=0)
    sp.add_argument("--lang", default="ja"); sp.add_argument("--model", default="large-v3")
    sp.add_argument("--hotwords", default=""); sp.add_argument("--out", required=True); sp.set_defaults(fn=cmd_transcribe)
    sp = sub.add_parser("relisten"); sp.add_argument("project"); sp.add_argument("--ids", required=True)
    sp.add_argument("--mode", default="per-cue", choices=["per-cue", "range"])
    sp.add_argument("--model", default="large-v3"); sp.add_argument("--lang", default="")
    sp.add_argument("--padding", type=int, default=350); sp.add_argument("--hotwords", default="")
    sp.add_argument("--track-id", default="main"); sp.set_defaults(fn=cmd_relisten)
    sp = sub.add_parser("export"); sp.add_argument("project"); sp.add_argument("--format", default="ass", choices=["ass", "srt"])
    sp.add_argument("--out", required=True); sp.add_argument("--secondary", default="")
    sp.add_argument("--title", default="BiSub"); sp.set_defaults(fn=cmd_export)

    a = p.parse_args(argv)
    a.fn(a)


if __name__ == "__main__":
    main()
