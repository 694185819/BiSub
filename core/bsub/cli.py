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


def cmd_spectro(a):
    from .media import spectrogram
    out(spectrogram(a.media, a.track, a.start, a.end or None, a.cols, a.bands))


def cmd_parse_sub(a):
    from .bilingual import load_foreign
    text = _read_text(a.file)
    ext = os.path.splitext(a.file)[1].lower()
    if ext in (".ass", ".ssa"):
        import re as _re
        parsed = assmod.parse_ass(text)
        segs = [{"start": e["start"], "end": e["end"], "text": e["text"], "style": e["style"],
                 "raw": e.get("raw", e["text"])} for e in parsed["events"]]
        dia, ann = load_foreign(parsed["events"])
        mx = _re.search(r"(?mi)^PlayResX:\s*(\d+)", text)
        my = _re.search(r"(?mi)^PlayResY:\s*(\d+)", text)
        out({"format": "ass", "styles": list(parsed["styles"].keys()), "styleDefs": parsed["styles"],
             "playResX": int(mx.group(1)) if mx else 1920,
             "playResY": int(my.group(1)) if my else 1080,
             "segments": segs, "dialogue": dia, "annotations": ann})
    else:
        segs = srtmod.parse_srt(text)
        out({"format": "srt", "segments": segs, "dialogue": segs, "annotations": []})


def cmd_transcribe(a):
    from .asr import transcribe_media
    res = transcribe_media(a.media, audio_track=a.track, model=a.model, language=a.lang,
                           hotwords=(a.hotwords.split(",") if a.hotwords else None),
                           recipe=(a.recipe or "raw"))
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
                   "recipe": (a.recipe or "raw"),
                   "hotwords": (a.hotwords.split(",") if a.hotwords else [])}
    projmod.save(proj, a.out)
    out({"ok": True, "out": a.out, "segments": len(t["segments"]), "project": proj})


def cmd_relisten(a):
    proj = projmod.load(a.project)
    ids = [x.strip() for x in a.ids.split(",") if x.strip()]
    from .asr import relisten
    res = relisten(proj, ids, mode=a.mode, model=a.model,
                   language=(a.lang or None), padding_ms=a.padding,
                   hotwords=(a.hotwords.split(",") if a.hotwords else None),
                   track_id=a.track_id, recipe=(a.recipe or "raw"))
    out({"ok": True, "results": res})


def cmd_qa(a):
    from . import qa as qamod
    from .asr import relisten
    proj = projmod.load(a.project)
    t = projmod.track(proj, a.track or "main")
    if t is None:
        raise SystemExit("track not found")
    segs = t["segments"]
    result = {"track": t["id"], "structural": qamod.structural(
        segs, cps=a.cps, maxchars=a.maxchars, minms=a.minms, maxms=a.maxms)}
    if a.ids:
        want = set(x.strip() for x in a.ids.split(",") if x.strip())
        segs = [s for s in segs if s["id"] in want]
    if a.asr and segs:
        res = relisten(proj, [s["id"] for s in segs], mode="per-cue", model=a.model,
                       language=(a.lang or None), track_id=t["id"], recipe=(a.recipe or "raw"))
        result["asr"] = qamod.asr_compare(segs, res, a.sim, include_all=getattr(a, "asr_all", False))
    result["counts"] = {"structural": len(result["structural"]), "asr": len(result.get("asr") or [])}
    out(result)


def cmd_compare(a):
    """A/B: re-recognize the same cues under several preprocessing recipes."""
    from .asr import relisten
    proj = projmod.load(a.project)
    ids = [x.strip() for x in a.ids.split(",") if x.strip()]
    recipes = [x.strip() for x in a.recipes.split(",") if x.strip()]
    outmap = {}
    for r in recipes:
        res = relisten(proj, ids, mode=a.mode, model=a.model, language=(a.lang or None),
                       hotwords=(a.hotwords.split(",") if a.hotwords else None),
                       track_id=a.track_id or "main", recipe=r)
        outmap[r] = {x["id"]: x for x in res}
    rows = [{"id": i,
             "texts": {r: (outmap[r].get(i) or {}).get("newText", "") for r in recipes}}
            for i in ids]
    out({"recipes": recipes, "rows": rows})


def cmd_sync_offset(a):
    from .snap import sync_offset, apply_offset
    proj = projmod.load(a.project)
    res = sync_offset(proj, track_id=(a.track or "main"), search_ms=a.search, step_ms=a.step)
    applied = False
    dst = a.out or a.project
    if a.apply and res["shift"]:
        apply_offset(proj, res["shift"])
        projmod.save(proj, dst)
        applied = True
    out({"ok": True, "out": dst if applied else "", "applied": applied, **res})


def cmd_snap_voice(a):
    from .snap import snap_voice
    proj = projmod.load(a.project)
    ids = [x.strip() for x in a.ids.split(",") if x.strip()] if a.ids else None
    changes = snap_voice(proj, track_id=(a.track or "main"), ids=ids, max_shift=int(a.max_shift))
    dst = a.out or a.project
    projmod.save(proj, dst)
    out({"ok": True, "out": dst, "changed": changes, "count": len(changes)})


def cmd_resplit(a):
    """把所选主轨句对应的副轨文本合回一段，再按主轨句子重新自动分句（split_foreign）。"""
    from .bilingual import split_foreign
    proj = projmod.load(a.project)
    main = projmod.track(proj, a.track or "main")
    sec = next((t for t in proj.get("tracks", []) if t.get("role") == "secondary"), None)
    if main is None or sec is None:
        raise SystemExit("track not found")
    want = set(x for x in (a.ids or "").split(",") if x)
    sel = [s for s in main.get("segments", []) if s.get("id") in want]
    sel.sort(key=lambda s: (s["start"], s["end"]))
    bid = {b["main"]: b["ext"] for b in proj.get("bindings", [])}
    ext_by = {s["id"]: s for s in sec.get("segments", [])}
    pairs = [(s, ext_by.get(bid.get(s.get("id")))) for s in sel]
    pairs = [(s, e) for s, e in pairs if e is not None]
    if len(pairs) < 2:
        raise SystemExit("need >=2 selected main cues that have a bound secondary cue")
    sel = [s for s, _ in pairs]
    exts = [e for _, e in pairs]
    joined = "".join((e.get("text") or "").strip() for e in exts)
    if not joined.strip():
        raise SystemExit("no secondary text bound to selection")
    if a.weight == "chars":
        weights = [max(1, len((s.get("text") or "").strip())) for s in sel]
    else:
        weights = [max(1, s["end"] - s["start"]) for s in sel]
    parts = split_foreign(joined, len(sel), weights)
    n = 0
    for e, t in zip(exts, parts):
        if (e.get("text") or "") != t:
            e["text"] = t
            n += 1
    dst = a.out or a.project
    projmod.save(proj, dst)
    out({"ok": True, "out": dst, "changed": n, "pieces": len(parts), "selected": len(sel)})


def cmd_patch(a):
    from .patch import apply as patch_apply
    proj = projmod.load(a.project)
    res = patch_apply(a.target, proj, track_id=a.track, style=a.style, write=a.write,
                      backup_dir=a.backup_dir or None)
    out({"ok": True, "target": a.target, **res})


def cmd_writeback(a):
    from .patch import writeback_template
    proj = projmod.load(a.project)
    res = writeback_template(a.target, proj, track_id=a.track, write=a.write,
                             backup_dir=a.backup_dir or None)
    out({"ok": True, "target": a.target, **res})


def cmd_assemble(a):
    from .ass import assemble_bilingual
    proj = projmod.load(a.project)
    raw = open(a.template, "rb").read()
    bom = raw.startswith(b"\xef\xbb\xbf")
    text = raw.decode("utf-8-sig")
    if getattr(a, "style_file", ""):
        style = json.load(open(a.style_file, encoding="utf-8-sig"))
    else:
        style = json.loads(a.style) if a.style else None
    outtext = assemble_bilingual(text, proj, a.track or "main", a.secondary or None, style)
    with open(a.out, "w", encoding="utf-8-sig" if bom else "utf-8", newline="") as f:
        f.write(outtext)
    out({"ok": True, "out": a.out})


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
        ann_track = next((t for t in proj.get("tracks", []) if t.get("role") == "annotation"), None)
        anns = None
        if ann_track:
            anns = [{"start": s["start"], "end": s["end"], "text": s.get("text", ""),
                     "x": s.get("x", 960), "y": s.get("y", 1050)} for s in ann_track["segments"]]
        text = assmod.build_ass(segs, sec, lang_main=lang_main, lang_secondary=lang_sec,
                                title=a.title, annotations=anns)
    with open(a.out, "w", encoding="utf-8-sig", newline="\n") as f:
        f.write(text)
    out({"ok": True, "out": a.out})


def _load_events(path):
    text = _read_text(path)
    ext = os.path.splitext(path)[1].lower()
    if ext in (".ass", ".ssa"):
        return assmod.parse_ass(text)["events"]
    segs = srtmod.parse_srt(text)
    return [{"style": "Default", "start": s["start"], "end": s["end"],
             "text": s["text"], "raw": s["text"]} for s in segs]


def cmd_merge(a):
    from .bilingual import load_foreign, merge_bilingual, clean_base
    base = []
    for e in _load_events(a.main):
        t = clean_base(e.get("text", ""))
        if t:
            base.append({"id": "m-%04d" % (len(base) + 1), "start": e["start"], "end": e["end"], "text": t})
    f_ev = _load_events(a.foreign)
    dia, ann = load_foreign(f_ev)
    res = merge_bilingual(base, dia, ann, base_lang=a.main_lang, foreign_lang=a.foreign_lang,
                          op_limit_ms=int(a.op * 1000))
    prj = projmod.new_project(a.media or "", duration=0, language=a.main_lang)
    if a.media:
        try:
            from .media import probe
            prj["media"]["duration"] = probe(a.media)["duration"]
        except Exception:
            pass
    mt = projmod.track(prj, "main")
    mt["language"] = a.main_lang
    mt["name"] = "主轨"
    mt["segments"] = [dict(b) for b in base]
    et = projmod.ensure_track(prj, "ext-1", "secondary", a.foreign_lang, "副轨")
    for i, b in enumerate(base):
        txt = res["foreign"].get(b["id"], "")
        if not txt:
            continue
        eid = "e-%04d" % (i + 1)
        et["segments"].append({"id": eid, "start": b["start"], "end": b["end"], "text": txt})
        prj["bindings"].append({"main": b["id"], "ext": eid})
    if res["annotations"]:
        at = projmod.ensure_track(prj, "ann", "annotation", a.foreign_lang, "发音标注")
        for i, x in enumerate(res["annotations"]):
            at["segments"].append({"id": "a-%04d" % (i + 1), "start": x["start"], "end": x["end"],
                                   "text": x["text"], "x": x["x"], "y": x["y"]})
    projmod.save(prj, a.out)
    out({"ok": True, "out": a.out, "stats": res["stats"], "segments": len(base)})


def cmd_align(a):
    from .bilingual import merge_bilingual, clean_base
    proj = projmod.load(a.project)
    main = projmod.track(proj, a.main or "main")
    if main is None:
        raise SystemExit("main track not found")
    sec = projmod.track(proj, a.foreign) if a.foreign else next(
        (t for t in proj.get("tracks", []) if t.get("role") == "secondary"), None)
    if sec is None:
        raise SystemExit("secondary (foreign) track not found")
    base = [{"id": s["id"], "start": s["start"], "end": s["end"],
             "text": clean_base(s.get("text", ""))} for s in main["segments"]]
    foreign = [{"start": s["start"], "end": s["end"], "text": s.get("text", "")}
               for s in sec["segments"] if (s.get("text") or "").strip()]
    res = merge_bilingual(base, foreign, [], base_lang=(main.get("language") or "zh"),
                          foreign_lang=(sec.get("language") or "ja"), op_limit_ms=int(a.op * 1000))
    sec["segments"] = []
    proj["bindings"] = []
    for i, b in enumerate(base):
        txt = res["foreign"].get(b["id"], "")
        if not txt:
            continue
        eid = "e-%04d" % (i + 1)
        sec["segments"].append({"id": eid, "start": b["start"], "end": b["end"], "text": txt})
        proj["bindings"].append({"main": b["id"], "ext": eid})
    # annotation track: re-attach to the nearest aligned main cue (times = cue times), recompute x if possible
    from .bilingual import ann_x
    ann_track = next((t for t in proj.get("tracks", []) if t.get("role") == "annotation"), None)
    if ann_track and ann_track.get("segments") and base:
        jtxt = {b["id"]: res["foreign"].get(b["id"], "") for b in base}
        for an in ann_track["segments"]:
            mid = (an["start"] + an["end"]) / 2
            c = min(base, key=lambda x: abs((x["start"] + x["end"]) / 2 - mid))
            an["start"] = c["start"]
            an["end"] = c["end"]
            if an.get("words"):
                an["x"] = ann_x(an, jtxt.get(c["id"], ""), None)
    # re-apply manual overrides (human edits must survive re-alignment)
    applied = 0
    by_start = {}
    for t in proj.get("tracks", []):
        by_start[t["id"]] = {int(s["start"]): s for s in t.get("segments", [])}
    for ov in proj.get("overrides", []):
        t = by_start.get(ov.get("track"))
        if not t:
            continue
        s = t.get(int(ov.get("start", -1)))
        if s is not None and ov.get("new") is not None:
            s["text"] = ov["new"]
            applied += 1
    res["stats"]["overrides_applied"] = applied
    dst = a.out or a.project
    projmod.save(proj, dst)
    out({"ok": True, "out": dst, "stats": res["stats"]})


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
    sp = sub.add_parser("spectro"); sp.add_argument("media"); sp.add_argument("--track", type=int, default=0)
    sp.add_argument("--start", type=int, default=0); sp.add_argument("--end", type=int, default=0)
    sp.add_argument("--cols", type=int, default=720); sp.add_argument("--bands", type=int, default=48)
    sp.set_defaults(fn=cmd_spectro)
    sp = sub.add_parser("models"); sp.add_argument("--lang", default=""); sp.set_defaults(fn=cmd_models)
    sp = sub.add_parser("parse-sub"); sp.add_argument("file"); sp.set_defaults(fn=cmd_parse_sub)
    sp = sub.add_parser("transcribe"); sp.add_argument("media"); sp.add_argument("--track", type=int, default=0)
    sp.add_argument("--lang", default="ja"); sp.add_argument("--model", default="large-v3")
    sp.add_argument("--hotwords", default=""); sp.add_argument("--out", required=True)
    sp.add_argument("--recipe", default="raw"); sp.set_defaults(fn=cmd_transcribe)
    sp = sub.add_parser("relisten"); sp.add_argument("project"); sp.add_argument("--ids", required=True)
    sp.add_argument("--mode", default="per-cue", choices=["per-cue", "range"])
    sp.add_argument("--model", default="large-v3"); sp.add_argument("--lang", default="")
    sp.add_argument("--padding", type=int, default=350); sp.add_argument("--hotwords", default="")
    sp.add_argument("--track-id", default="main"); sp.add_argument("--recipe", default="raw")
    sp.set_defaults(fn=cmd_relisten)
    sp = sub.add_parser("qa"); sp.add_argument("project"); sp.add_argument("--track", default="main")
    sp.add_argument("--asr", action="store_true"); sp.add_argument("--ids", default="")
    sp.add_argument("--model", default="large-v3"); sp.add_argument("--lang", default="")
    sp.add_argument("--sim", type=float, default=0.6); sp.add_argument("--recipe", default="raw")
    sp.add_argument("--asr-all", action="store_true")
    sp.add_argument("--cps", type=float, default=20); sp.add_argument("--maxchars", type=int, default=25)
    sp.add_argument("--minms", type=int, default=500); sp.add_argument("--maxms", type=int, default=7000)
    sp.set_defaults(fn=cmd_qa)
    sp = sub.add_parser("compare"); sp.add_argument("project"); sp.add_argument("--ids", required=True)
    sp.add_argument("--recipes", default="raw,loudnorm"); sp.add_argument("--mode", default="per-cue", choices=["per-cue", "range"])
    sp.add_argument("--model", default="large-v3"); sp.add_argument("--lang", default=""); sp.add_argument("--hotwords", default="")
    sp.add_argument("--track-id", default="main"); sp.set_defaults(fn=cmd_compare)
    sp = sub.add_parser("sync-offset"); sp.add_argument("project"); sp.add_argument("--track", default="main")
    sp.add_argument("--search", type=int, default=3000); sp.add_argument("--step", type=int, default=50)
    sp.add_argument("--apply", action="store_true"); sp.add_argument("--out", default="")
    sp.set_defaults(fn=cmd_sync_offset)
    sp = sub.add_parser("resplit"); sp.add_argument("project"); sp.add_argument("--track", default="main")
    sp.add_argument("--ids", default=""); sp.add_argument("--weight", default="chars", choices=["chars", "duration"])
    sp.add_argument("--out", default="")
    sp.set_defaults(fn=cmd_resplit)
    sp = sub.add_parser("snap-voice"); sp.add_argument("project"); sp.add_argument("--track", default="main")
    sp.add_argument("--ids", default=""); sp.add_argument("--out", default="")
    sp.add_argument("--max-shift", type=int, default=700); sp.set_defaults(fn=cmd_snap_voice)
    sp = sub.add_parser("patch"); sp.add_argument("target"); sp.add_argument("--project", required=True)
    sp.add_argument("--track", default="main"); sp.add_argument("--style", default="")
    sp.add_argument("--write", action="store_true"); sp.add_argument("--backup-dir", default="")
    sp.set_defaults(fn=cmd_patch)
    sp = sub.add_parser("writeback"); sp.add_argument("target"); sp.add_argument("--project", required=True)
    sp.add_argument("--track", default="main"); sp.add_argument("--write", action="store_true")
    sp.add_argument("--backup-dir", default="")
    sp.set_defaults(fn=cmd_writeback)
    sp = sub.add_parser("assemble"); sp.add_argument("project"); sp.add_argument("--template", required=True)
    sp.add_argument("--out", required=True); sp.add_argument("--track", default="main")
    sp.add_argument("--secondary", default=""); sp.add_argument("--style", default=""); sp.add_argument("--style-file", default="")
    sp.set_defaults(fn=cmd_assemble)
    sp = sub.add_parser("export"); sp.add_argument("project"); sp.add_argument("--format", default="ass", choices=["ass", "srt"])
    sp.add_argument("--out", required=True); sp.add_argument("--secondary", default="")
    sp.add_argument("--title", default="BiSub"); sp.set_defaults(fn=cmd_export)
    sp = sub.add_parser("merge")
    sp.add_argument("--main", required=True); sp.add_argument("--foreign", required=True)
    sp.add_argument("--main-lang", default="zh"); sp.add_argument("--foreign-lang", default="ja")
    sp.add_argument("--op", type=float, default=100.0); sp.add_argument("--media", default="")
    sp.add_argument("--out", required=True); sp.set_defaults(fn=cmd_merge)
    sp = sub.add_parser("align"); sp.add_argument("project"); sp.add_argument("--out", default="")
    sp.add_argument("--main", default="main"); sp.add_argument("--foreign", default="")
    sp.add_argument("--op", type=float, default=100.0); sp.set_defaults(fn=cmd_align)

    a = p.parse_args(argv)
    a.fn(a)


if __name__ == "__main__":
    main()
