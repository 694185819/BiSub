# -*- coding: utf-8 -*-
"""ASS reader / writer used by BiSub.

Reader: extracts styles and Dialogue events (plain text, override tags removed).
Writer: emits a MAW/BiSub-style bilingual ASS with three styles (main / secondary / annotation).
"""
import re

from .timeutil import fmt_ass, to_ms

TAG = re.compile(r"\{[^}]*\}")

STYLE_FIELDS = [
    "Name", "Fontname", "Fontsize", "PrimaryColour", "SecondaryColour", "OutlineColour", "BackColour",
    "Bold", "Italic", "Underline", "StrikeOut", "ScaleX", "ScaleY", "Spacing", "Angle",
    "BorderStyle", "Outline", "Shadow", "Alignment", "MarginL", "MarginR", "MarginV", "Encoding",
]


def _style(name, font, size, primary, outline_colour, back_colour, scale_x=100, scale_y=100,
           bold=0, italic=0, underline=0, strike=0, spacing=0, angle=0, border_style=1,
           outline=2.5, shadow=0, align=2, margin_l=30, margin_r=30, margin_v=60, encoding=1):
    return {
        "Name": name, "Fontname": font, "Fontsize": size, "PrimaryColour": primary,
        "SecondaryColour": "&H000000FF", "OutlineColour": outline_colour, "BackColour": back_colour,
        "Bold": bold, "Italic": italic, "Underline": underline, "StrikeOut": strike,
        "ScaleX": scale_x, "ScaleY": scale_y, "Spacing": spacing, "Angle": angle,
        "BorderStyle": border_style, "Outline": outline, "Shadow": shadow, "Alignment": align,
        "MarginL": margin_l, "MarginR": margin_r, "MarginV": margin_v, "Encoding": encoding,
    }


DEFAULT_STYLES = {
    "zh": _style("中文", "FZZhunYuan-M02", 68, "&H00FFFFFF", "&H00020101", "&H00000000",
                 outline=3.75, shadow=3.75, margin_l=100, margin_r=100),
    "ja": _style("日文", "ＤＦ華康ゴシック体W5", 37, "&H00FFFFFF", "&H00000000", "&H00000000",
                 scale_y=97, outline=2.5, shadow=0, margin_l=30, margin_r=30),
    "ann": _style("发音标注", "ＤＦ隷書体", 20, "&H00FFFFFF", "&H00000000", "&H00000000",
                  margin_l=10, margin_r=10, margin_v=30),
}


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


def _style_for(lang, styles):
    return styles["zh"] if (lang or "").lower().startswith("zh") else styles["ja"]


def build_ass(segments_main, segments_secondary=None, lang_main="zh", lang_secondary="ja",
              styles=None, title="BiSub", annotations=None):
    """Emit a bilingual ASS (optional furigana/annotation events).

    Both language tracks share the same 1920x1080 canvas and MarginV=60; in libass the first
    drawn event sits at the bottom, so Japanese is written before Chinese at equal start times
    (Chinese stays on top, like the GANGSTA files). Annotations are positioned with a pos override.
    """
    styles = styles or DEFAULT_STYLES
    main_style = _style_for(lang_main, styles)
    sec_style = _style_for(lang_secondary, styles)
    ann_style = styles.get("ann")
    used = [main_style]
    if sec_style["Name"] != main_style["Name"]:
        used.append(sec_style)
    if annotations and ann_style is not None:
        used.append(ann_style)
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
    ]
    for st in used:
        lines.append(_fmt_style(st))
    lines += [
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    order = []
    for s in segments_main:
        order.append((s, main_style, 1))
    for s in segments_secondary or []:
        order.append((s, sec_style, 0 if sec_style["Name"] == "日文" else 1))
    for s in annotations or []:
        order.append((s, ann_style or main_style, -1))
    order.sort(key=lambda x: (x[0]["start"], x[2]))
    for s, st, kind in order:
        text = (s.get("text") or "").replace("\n", "\\N")
        if kind == -1:
            x = s.get("x", 960)
            y = s.get("y", 1050)
            text = "{\\fs20\\pos(%d,%d)}%s" % (int(x), int(y), text)
        lines.append("Dialogue: 0,%s,%s,%s,,0,0,0,,%s" % (
            fmt_ass(s["start"]), fmt_ass(s["end"]), st["Name"], text))
    return "\n".join(lines) + "\n"
