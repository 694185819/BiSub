# -*- coding: utf-8 -*-
"""ASS reader / writer used by BiSub.

Reader: extracts styles and Dialogue events (plain text, override tags removed).
Writer: emits a MAW/BiSub-style bilingual ASS with three styles (main / secondary / annotation).
"""
import re

from .timeutil import fmt_ass, to_ms

TAG = re.compile(r"\{[^}]*\}")

DEFAULT_STYLES = {
    "main": {
        "name": "中文",
        "font": "FZZhunYuan-M02",
        "size": 68,
        "primary": "&H00FFFFFF",
        "outline_colour": "&H00020101",
        "back_colour": "&H00000000",
        "bold": 0,
        "italic": 0,
        "underline": 0,
        "strike": 0,
        "scale_x": 100,
        "scale_y": 100,
        "spacing": 0,
        "angle": 0,
        "border_style": 1,
        "outline": 3.75,
        "shadow": 3.75,
        "align": 2,
        "margin_l": 100,
        "margin_r": 100,
        "margin_v": 60,
        "encoding": 1,
    },
    "secondary": {
        "name": "日文",
        "font": "ＤＦ華康ゴシック体W5",
        "size": 37,
        "primary": "&H00FFFFFF",
        "outline_colour": "&H00000000",
        "back_colour": "&H00000000",
        "bold": 0,
        "italic": 0,
        "underline": 0,
        "strike": 0,
        "scale_x": 100,
        "scale_y": 97,
        "spacing": 0,
        "angle": 0,
        "border_style": 1,
        "outline": 2.5,
        "shadow": 0,
        "align": 2,
        "margin_l": 30,
        "margin_r": 30,
        "margin_v": 60,
        "encoding": 1,
    },
}

STYLE_FIELDS = [
    "Name", "Fontname", "Fontsize", "PrimaryColour", "SecondaryColour", "OutlineColour", "BackColour",
    "Bold", "Italic", "Underline", "StrikeOut", "ScaleX", "ScaleY", "Spacing", "Angle",
    "BorderStyle", "Outline", "Shadow", "Alignment", "MarginL", "MarginR", "MarginV", "Encoding",
]


def parse_ass(text):
    """Return {'styles': {name: {...}}, 'events': [{'style','start','end','text','raw'}]}."""
    text = text.replace("\ufeff", "").replace("\r\n", "\n").replace("\r", "\n")
    styles = {}
    events = []
    section = None
    ev_format = None
    st_fields = None
    for line in text.split("\n"):
        s = line.strip()
        if s.startswith("[") and s.endswith("]"):
            section = s[1:-1].lower()
            continue
        if section and "styles" in section:
            if s.startswith("Format:"):
                st_fields = [x.strip() for x in s[len("Format:"):].split(",")]
            elif s.startswith("Style:"):
                vals = [x.strip() for x in s[len("Style:"):].split(",")]
                d = dict(zip(st_fields, vals)) if st_fields else {}
                if not d and len(vals) >= 23:
                    d = dict(zip(STYLE_FIELDS, vals))
                name = d.get("Name", vals[0] if vals else "")
                styles[name] = d
        elif section == "events":
            if s.startswith("Format:"):
                ev_format = [x.strip() for x in s[len("Format:"):].split(",")]
            elif s.startswith("Dialogue:"):
                body = s[len("Dialogue:"):].lstrip()
                fields = [x.strip() for x in body.split(",", 9)]
                if len(fields) < 10:
                    continue
                if ev_format and len(ev_format) == 10:
                    d = dict(zip(ev_format, fields))
                else:
                    d = dict(zip(["Layer", "Start", "End", "Style", "Name", "MarginL", "MarginR", "MarginV", "Effect", "Text"], fields))
                raw = d.get("Text", "")
                plain = TAG.sub("", raw).replace("\\N", " ").replace("\\n", " ").strip()
                events.append({
                    "style": d.get("Style", "Default"),
                    "start": to_ms(d.get("Start", "0:00:00.00")),
                    "end": to_ms(d.get("End", "0:00:00.00")),
                    "text": plain,
                    "raw": raw,
                })
    return {"styles": styles, "events": events}


def _fmt_style(d):
    return "Style: " + ",".join(str(d.get(k, "")) for k in STYLE_FIELDS)


def build_ass(segments_main, segments_secondary=None, styles=None, title="BiSub"):
    """segments_*: list of {'start','end','text'} in ms. Secondary may be None."""
    styles = styles or DEFAULT_STYLES
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        "PlayResX: 1920",
        "PlayResY: 1080",
        "ScaledBorderAndShadow: yes",
        "Title: " + title,
        "",
        "[V4+ Styles]",
        "Format: " + ", ".join(STYLE_FIELDS),
        _fmt_style(styles["main"]),
        _fmt_style(styles["secondary"]),
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    order = []
    for s in segments_main:
        order.append(("main", s))
    for s in segments_secondary or []:
        order.append(("secondary", s))
    order.sort(key=lambda x: (x[1]["start"], x[0]))
    for kind, s in order:
        text = (s.get("text") or "").replace("\n", "\\N")
        lines.append("Dialogue: 0,%s,%s,%s,,0,0,0,,%s" % (
            fmt_ass(s["start"]), fmt_ass(s["end"]), styles[kind]["name"], text))
    return "\n".join(lines) + "\n"
