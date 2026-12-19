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


def assemble_bilingual(template_text, project, track_id="main", secondary_id=None, style=None):
    """主轨：模板回写（保留原样式/标签）；副轨：追加到自定义样式 style 的 Dialogue 行。

    style: {name, fontname, fontsize, primary, outlineColor, outline, shadow, bold, alignment, marginV}
    """
    from .patch import writeback_text

    nl = "\r\n" if "\r\n" in template_text else "\n"
    st = dict(style or {})
    sname = str(st.get("name") or "副轨").strip() or "副轨"

    # 0) 双语 ASS 模板（文件本身时间轴已对好）：副轨样式本来就在文件里 →
    #    直接按原样式回写两轨（不追加新样式）
    _tr0 = next((t for t in project.get("tracks", []) if t["id"] == track_id), None)
    _sec0 = None
    if secondary_id:
        _sec0 = next((t for t in project.get("tracks", []) if t["id"] == secondary_id), None)
    if _tr0 is not None and _sec0 is not None:
        _ss = {s.get("style") for s in _sec0.get("segments", []) if s.get("style")}
        if _ss and any(e["style"] in _ss for e in parse_ass(template_text)["events"]):
            _ms = {s.get("style") for s in _tr0.get("segments", []) if s.get("style")} or None
            t0, _c0, _m0, _mt0 = writeback_text(template_text, _tr0.get("segments", []), only_style=_ms)
            t0, _c1, _m1, _mt1 = writeback_text(t0, _sec0.get("segments", []), only_style=_ss)
            return t0

    # 1) 去掉上次追加的副轨行（避免重复保存叠一堆）
    lines = template_text.split(nl)
    keep = []
    for ln in lines:
        if ln.startswith("Dialogue:"):
            parts = ln.split(",", 4)
            if len(parts) >= 4 and parts[3].strip() == sname:
                continue
        keep.append(ln)
    text = nl.join(keep)

    # 2) 主轨：模板回写（保留原行样式）
    tr = None
    for t in project.get("tracks", []):
        if t["id"] == track_id:
            tr = t
            break
    if tr is None:
        raise ValueError("track not found: %s" % track_id)
    text, changed, missing, matched = writeback_text(text, tr.get("segments", []))

    sec = None
    if secondary_id:
        for t in project.get("tracks", []):
            if t["id"] == secondary_id:
                sec = t
                break
    if sec is None:
        return text

    # 3) 样式定义：以模板里的 Default（或同名样式）为底，套自定义值
    styles = parse_ass(text)["styles"]
    base = styles.get(sname) or styles.get("Default") or next(iter(styles.values()), None)
    if base is None:
        return text
    d = dict(base)
    d["Name"] = sname
    if st.get("fontname"):
        d["Fontname"] = st["fontname"]
    if st.get("fontsize"):
        d["Fontsize"] = str(st["fontsize"])
    if st.get("primary"):
        d["PrimaryColour"] = st["primary"]
    if st.get("outlineColor"):
        d["OutlineColour"] = st["outlineColor"]
    if st.get("outline") is not None:
        d["Outline"] = str(st["outline"])
    if st.get("shadow") is not None:
        d["Shadow"] = str(st["shadow"])
    if st.get("bold") is not None:
        d["Bold"] = "-1" if st.get("bold") else "0"
    if st.get("alignment") is not None:
        d["Alignment"] = str(st["alignment"])
    if st.get("marginV") is not None:
        d["MarginV"] = str(st["marginV"])

    style_line = "Style: " + ",".join(str(d.get(k, "")) for k in STYLE_FIELDS)

    lines = text.split(nl)
    replaced = False
    last_style = -1
    for i, ln in enumerate(lines):
        if ln.startswith("Style:"):
            last_style = i
            nm = ln[len("Style:"):].split(",", 1)[0].strip()
            if nm == sname:
                lines[i] = style_line
                replaced = True
                break
    if not replaced:
        if last_style >= 0:
            lines.insert(last_style + 1, style_line)
        else:
            lines.append(style_line)

    # 4) 追加副轨 Dialogue 行
    segs = [s for s in sec.get("segments", []) if (s.get("text") or "").strip()]
    for s in segs:
        tx = (s.get("text") or "").replace("\n", "\\N")
        lines.append("Dialogue: 0,%s,%s,%s,,0,0,0,,%s" % (
            fmt_ass(int(s["start"])), fmt_ass(int(s["end"])), sname, tx))

    return nl.join(lines) + nl
