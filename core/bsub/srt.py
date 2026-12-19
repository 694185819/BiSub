# -*- coding: utf-8 -*-
"""SRT reader / writer (integer ms internally)."""
import re

from .timeutil import fmt_srt, to_ms


def parse_srt(text):
    text = text.replace("\ufeff", "").replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n\s*\n", text.strip())
    out = []
    for b in blocks:
        lines = [x for x in b.split("\n") if x.strip()]
        if not lines:
            continue
        idx = 0
        if re.fullmatch(r"\d+", lines[0].strip()) and len(lines) > 1:
            idx = 1
        if idx >= len(lines) or "-->" not in lines[idx]:
            continue
        m = re.match(r"^\s*(\S+)\s*-->\s*(\S+)", lines[idx])
        if not m:
            continue
        body = "\n".join(lines[idx + 1 :]).strip()
        out.append({"start": to_ms(m.group(1)), "end": to_ms(m.group(2)), "text": body})
    out.sort(key=lambda x: x["start"])
    return out


def emit_srt(segments):
    parts = []
    for i, s in enumerate(segments, 1):
        parts.append("%d\n%s --> %s\n%s\n" % (i, fmt_srt(s["start"]), fmt_srt(s["end"]), s.get("text", "")))
    return "\n".join(parts)
