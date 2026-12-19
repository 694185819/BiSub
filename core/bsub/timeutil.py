# -*- coding: utf-8 -*-
"""Time helpers: everything inside BiSub is integer milliseconds."""
import re


def to_ms(value):
    """Accept 'HH:MM:SS.mmm', 'MM:SS.mmm', seconds (int/float) -> int ms."""
    if isinstance(value, (int, float)):
        return int(round(value * 1000))
    s = str(value).strip().replace(",", ".")
    m = re.match(r"^(\d+):(\d+):(\d+(?:\.\d+)?)$", s)
    if m:
        h, mi, sec = int(m.group(1)), int(m.group(2)), float(m.group(3))
        return int(round((h * 3600 + mi * 60 + sec) * 1000))
    m = re.match(r"^(\d+):(\d+(?:\.\d+)?)$", s)
    if m:
        return int(round((int(m.group(1)) * 60 + float(m.group(2))) * 1000))
    return int(round(float(s) * 1000))


def fmt_ass(ms):
    """milliseconds -> H:MM:SS.cc (ASS time, centisecond precision)."""
    ms = max(0, int(round(ms)))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, cs = divmod(rem, 1000)
    return "%d:%02d:%02d.%02d" % (h, m, s, cs // 10)


def fmt_srt(ms):
    """milliseconds -> HH:MM:SS,mmm (SRT time)."""
    ms = max(0, int(round(ms)))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, mil = divmod(rem, 1000)
    return "%02d:%02d:%02d,%03d" % (h, m, s, mil)


def fmt_clock(ms):
    """milliseconds -> HH:MM:SS.mmm (UI display)."""
    ms = max(0, int(round(ms)))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, mil = divmod(rem, 1000)
    return "%02d:%02d:%02d.%03d" % (h, m, s, mil)
