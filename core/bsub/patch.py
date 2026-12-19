# -*- coding: utf-8 -*-
"""In-place patch of an existing ASS file from a project.

GANGSTA rule: only the target style's lines are rewritten; every other line, the style block,
timings and tags stay byte-for-byte identical; each rewritten line is verified against the text
recorded at import (`orig`); a backup is written outside the subtitle folder; default is dry-run.
"""
import io
import os
import re
import shutil
import time

from .ass import parse_ass
from .media import cache_dir
from .timeutil import to_ms

TAG = re.compile(r"\{[^}]*\}")
LEAD_TAG = re.compile(r"^((?:\{[^}]*\})+)")
ELL = re.compile(r"\.{3,}|…+|･{2,}|・{2,}|‥+|。{2,}")


def _plain(raw):
    t = TAG.sub("", raw).replace("\\N", " ").replace("\\n", " ")
    t = ELL.sub("⋯", t)
    return re.sub(r"\s+", " ", t).strip()


def apply(target, project, track_id="main", style=None, write=False, backup_dir=None):
    """Rewrite the target ASS lines of `style` with the project track's text.

    Returns {'changed': [...], 'unchanged': n, 'missing': [...], 'skipped': [...],
             'backup': path|None}.
    """
    t = None
    for tr in project.get("tracks", []):
        if tr["id"] == track_id:
            t = tr
            break
    if t is None:
        raise ValueError("track not found: %s" % track_id)
    style = style or t.get("name") or "日文"
    raw_bytes = open(target, "rb").read()
    bom = raw_bytes.startswith(b"\xef\xbb\xbf")
    text = raw_bytes.decode("utf-8-sig")
    nl = "\r\n" if "\r\n" in text else "\n"
    lines = text.split(nl)

    parsed = parse_ass(text)
    evs = parsed["events"]
    # map project segments by start ms
    seg_by_start = {}
    for s in t.get("segments", []):
        seg_by_start.setdefault(int(s["start"]), []).append(s)

    ev_i = 0
    changed, skipped, missing = [], [], []
    seen_starts = set()
    for i, ln in enumerate(lines):
        if not ln.startswith("Dialogue:"):
            continue
        e = evs[ev_i] if ev_i < len(evs) else None
        ev_i += 1
        if e is None or e["style"] != style:
            continue
        key = int(e["start"])
        cands = seg_by_start.get(key)
        if not cands:
            missing.append({"start": key, "text": e["text"]})
            continue
        seg = cands[0]
        seen_starts.add(key)
        new = (seg.get("text") or "").replace("\n", " ")
        old_plain = _plain(e["raw"])
        if _plain(new) == _plain(old_plain):
            continue
        orig = seg.get("orig")
        if orig is not None and _plain(orig) != _plain(old_plain):
            skipped.append({"start": key, "file": old_plain[:40], "orig": _plain(orig)[:40], "new": new[:40]})
            continue
        f = ln.split(",", 9)
        lead = LEAD_TAG.match(f[9])
        f[9] = (lead.group(1) if lead else "") + new
        lines[i] = ",".join(f)
        changed.append({"start": key, "style": style, "old": old_plain, "new": new})

    for key, segs in seg_by_start.items():
        if key not in seen_starts:
            missing.append({"start": key, "text": (segs[0].get("text") or "")[:40]})

    backup = None
    if write and changed:
        bdir = backup_dir or os.path.join(cache_dir(), "patch_backups")
        os.makedirs(bdir, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup = os.path.join(bdir, os.path.basename(target) + "." + stamp + ".ass")
        shutil.copy2(target, backup)
        data = nl.join(lines).encode("utf-8")
        if bom:
            data = b"\xef\xbb\xbf" + data
        open(target, "wb").write(data)
    return {"changed": changed, "skipped": skipped, "missing": missing, "backup": backup,
            "mode": "write" if write else "dry-run"}


def writeback_text(text, segs, only_style=None):
    """在 ASS 文本上做模板回写（不读写文件）。返回 (新文本, changed, missing, matched)。

    only_style: 只处理这些 style 名的 Dialogue 行（双语 ASS 时防止两条轨互相误配）。
    """
    from .timeutil import fmt_ass

    nl = "\r\n" if "\r\n" in text else "\n"
    lines = text.split(nl)
    evs = parse_ass(text)["events"]

    by_plain = {}
    for i, s in enumerate(segs):
        k = _plain(s.get("orig") if s.get("orig") is not None else (s.get("text") or ""))
        by_plain.setdefault(k, []).append(i)
    used = set()
    ev_i = 0
    changed, missing = [], []
    for i, ln in enumerate(lines):
        if not ln.startswith("Dialogue:"):
            continue
        e = evs[ev_i] if ev_i < len(evs) else None
        ev_i += 1
        if e is None:
            continue
        if only_style and e["style"] not in only_style:
            continue
        old_plain = _plain(e["raw"])
        cands = [k for k in by_plain.get(old_plain, []) if k not in used]
        if not cands:
            # 保存过一次后 orig 文本可能已变 → 退化用开始时间匹配
            cands = [k for k, s in enumerate(segs) if k not in used and int(s["start"]) == int(e["start"])]
        if not cands:
            missing.append({"start": e["start"], "style": e["style"], "text": old_plain[:40]})
            continue
        k = min(cands, key=lambda kk: abs(int(segs[kk]["start"]) - int(e["start"])))
        used.add(k)
        s = segs[k]
        new_text = (s.get("text") or "").replace("\n", " ")
        ns, ne = int(s["start"]), int(s["end"])
        if ns == e["start"] and ne == e["end"] and _plain(new_text) == old_plain:
            continue
        f = ln.split(",", 9)
        if len(f) < 10:
            continue
        f[1] = fmt_ass(ns)
        f[2] = fmt_ass(ne)
        lead = LEAD_TAG.match(f[9])
        f[9] = (lead.group(1) if lead else "") + new_text
        lines[i] = ",".join(f)
        changed.append({"start": ns, "old_start": e["start"], "style": e["style"],
                        "old": old_plain, "new": new_text})
    return nl.join(lines), changed, missing, len(used)


def writeback_template(target, project, track_id="main", write=False, backup_dir=None):
    """模板回写（保留原 ASS 的每条样式/标签）。默认 dry-run。"""
    t = None
    for tr in project.get("tracks", []):
        if tr["id"] == track_id:
            t = tr
            break
    if t is None:
        raise ValueError("track not found: %s" % track_id)

    raw_bytes = open(target, "rb").read()
    bom = raw_bytes.startswith(b"\xef\xbb\xbf")
    text = raw_bytes.decode("utf-8-sig")
    segs = t.get("segments", [])
    only = {s.get("style") for s in segs if s.get("style")} or None
    new_text, changed, missing, matched = writeback_text(text, segs, only_style=only)

    backup = None
    if write and changed:
        bdir = backup_dir or os.path.join(cache_dir(), "patch_backups")
        os.makedirs(bdir, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup = os.path.join(bdir, os.path.basename(target) + "." + stamp + ".ass")
        shutil.copy2(target, backup)
        data = new_text.encode("utf-8")
        if bom:
            data = b"\xef\xbb\xbf" + data
        open(target, "wb").write(data)
    return {"changed": changed, "missing": missing, "matched": matched, "backup": backup,
            "mode": "write" if write else "dry-run"}
