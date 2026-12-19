# -*- coding: utf-8 -*-
"""QA for a project track: structural problems + optional ASR mismatch flags."""
import difflib
import re

PUNCT = re.compile(r"[\s、。！？!?…‥・—ー~～「」『』（）()\"♪,.\':;※⋯\u3000]")


def norm(s):
    return PUNCT.sub("", s or "")


def structural(segs, cps=20, maxchars=25, minms=500, maxms=7000):
    """Offline checks: empty text, zero/negative duration, overlap, duplicate, CPS, line length, durations."""
    flags = []
    prev = None
    for s in segs:
        issues = []
        t = (s.get("text") or "").strip()
        if not t:
            issues.append("空文本")
        if s["end"] <= s["start"]:
            issues.append("时长<=0")
        if s["start"] < 0:
            issues.append("负时间")
        if t and s["end"] > s["start"]:
            nchar = len(re.sub(r"\s", "", t))
            dur = s["end"] - s["start"]
            cpsv = nchar / (dur / 1000.0)
            if cpsv > cps:
                issues.append("阅读速度过快 %.1f 字/秒" % cpsv)
            if maxchars and nchar > maxchars:
                issues.append("单行过长 %d 字" % nchar)
            if minms and dur < minms:
                issues.append("时长过短 %.2fs" % (dur / 1000.0))
            if maxms and dur > maxms:
                issues.append("时长过长 %.1fs" % (dur / 1000.0))
        if prev is not None:
            if s["start"] < prev["end"] - 1:
                issues.append("与上一条重叠 %dms" % (prev["end"] - s["start"]))
            if norm(t) and norm(t) == norm(prev.get("text")):
                issues.append("与上一条文字相同")
        if issues:
            flags.append({"id": s["id"], "start": s["start"], "end": s["end"],
                          "text": s.get("text", ""), "issues": issues})
        prev = s
    return flags


def asr_compare(segs, results, sim_threshold=0.6, include_all=False):
    """Compare segments against per-cue ASR results (from asr.relisten).

    include_all=True also returns matching rows (issues=[]) so the UI can show the
    recognised text and offer「采用」even when similarity is high.
    """
    by_id = {r["id"]: r for r in results}
    flags = []
    for s in segs:
        r = by_id.get(s["id"])
        if not r:
            continue
        cur, heard = norm(s.get("text")), norm(r.get("newText"))
        ratio = difflib.SequenceMatcher(None, cur, heard, autojunk=False).ratio() if (cur and heard) else 0.0
        issues = []
        if not heard:
            issues.append("未识别到语音")
        elif ratio < sim_threshold:
            issues.append("与识别不符(%.2f)" % ratio)
        if issues or include_all:
            flags.append({"id": s["id"], "start": s["start"], "end": s["end"],
                          "text": s.get("text", ""), "heard": r.get("newText", ""),
                          "similarity": round(ratio, 3), "confidence": r.get("confidence"),
                          "issues": issues})
    return flags
