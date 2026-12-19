# -*- coding: utf-8 -*-
"""Bilingual alignment: map foreign subtitle events onto the base track's timeline.

Ported from the GANGSTA build rules (build_gangsta.py):
  * base track timing is authoritative: every foreign / annotation event inherits the base
    cue's exact start and end;
  * one foreign line covering several base cues is cut at the most natural clause boundary
    (scoring: clause end / space / honorific / kana->kanji bonuses; kanji-kanji,
    katakana-katakana and small-kana penalties; proportional target);
  * roll-up echo duplicates in the OCR source are dropped;
  * "漢字=読み" inline tokens and separate annotation events become annotation lines;
  * OP region: when the base cue is itself Japanese lyrics, the foreign text reuses it.

All times are integer milliseconds.
"""
import difflib
import re

TAG = re.compile(r"\{[^}]*\}")
POS = re.compile(r"\\pos\((\d+),(\d+)\)")
ELL = re.compile(r"\.{3,}|…+|･{2,}|・{2,}|‥+|。{2,}")
ANO = re.compile(r"([^\s=]+)=([^\s]+)")
KANJI = re.compile(r"[\u4e00-\u9fff]")
KANA = re.compile(r"[\u3040-\u30ff]")

CLAUSE_END = "。、！？!?⋯"
PARTICLE = "をにがはでとへものけどしなよねさからまでわぞぜ"
HONORIFIC_ENDS = ("ちゃん", "さん", "くん", "様", "殿", "君")
JP_FS = 37.0
ANN_Y = 1050


def _clean(text):
    t = TAG.sub("", text).replace("\\N", " ").replace("\\n", " ")
    t = ELL.sub("⋯", t)
    return re.sub(r"\s+", " ", t).strip()


def clean_base(text):
    """Base (Chinese) keeps its override tags and spacing; only line breaks and 3+ dots change."""
    t = text.replace("\\N", " ").replace("\\n", " ")
    return ELL.sub("⋯", t).strip()


def is_reading(t):
    """A real furigana annotation is a short kana-only string."""
    return (0 < len(t) <= 12 and not KANJI.search(t)
            and not re.search(r"[（）()\[\]？?。、，,！!⋯\s]", t))


def load_foreign(events):
    """Split raw foreign events into (dialogue list, annotation list).

    events: [{'style','start','end','text','raw'}, ...] (from parse_ass or built on the fly).
    Handles separate annotation events (style name contains 标注/annotation/ruby) and
    inline "漢字=読み" tokens in dialogue.
    """
    dia, ann = [], []
    for e in events:
        raw = e.get("raw")
        if raw is None:
            raw = e.get("text", "")
        body = _clean(raw)
        if not body:
            continue
        style = e.get("style", "")
        m = POS.search(raw)
        px = int(m.group(1)) if m else None
        if "标注" in style or "annot" in style.lower() or "ruby" in style.lower() or "注音" in style:
            if is_reading(body):
                ann.append({"start": e["start"], "end": e["end"], "text": body, "x": px})
            elif len(body) > 12 or re.search(r"[（）()？?。、！!⋯]", body):
                dia.append({"start": e["start"], "end": e["end"], "text": body, "x": px})
            # otherwise: OCR junk (二 / □) -> dropped
            continue
        if "=" in body:
            pairs = ANO.findall(body)
            if pairs:
                for kanji, reading in pairs:
                    body = body.replace("%s=%s" % (kanji, reading), " ")
                keep = "　".join(r for _, r in pairs)
                ann.append({"start": e["start"], "end": e["end"], "text": keep, "x": None,
                            "words": [k for k, _ in pairs]})
                body = re.sub(r"\s+", " ", body).strip()
        if body:
            dia.append({"start": e["start"], "end": e["end"], "text": body, "x": px})
    return dia, ann


def dedupe(texts):
    """Join foreign pieces while dropping the roll-up echoes the OCR repeats."""
    out = []
    norm = lambda s: re.sub(r"\s+", "", s)
    for t in texts:
        t = (t or "").strip()
        na = norm(t)
        if not na:
            continue
        merged = False
        for k, prev in enumerate(out):
            nb = norm(prev)
            if na == nb or na in nb:
                merged = True
                break
            if nb in na:
                out[k] = t
                merged = True
                break
        if not merged:
            out.append(t)
    return " ".join(out)


def split_foreign(text, k, weights):
    """Cut text into k pieces at the most natural boundaries near the proportional points."""
    if k <= 1:
        return [text]
    n = len(text)
    if n < k:
        return [text] + [""] * (k - 1)
    total = sum(weights) or 1.0
    parts, prev, acc = [], 0, 0.0
    for j in range(k - 1):
        acc += weights[j]
        target = n * acc / total
        best, best_score = None, -1e9
        for p in range(max(prev + 1, int(target) - 9), min(n, int(target) + 10) + 1):
            if p <= prev or p >= n:
                continue
            left, right = text[p - 1], text[p]
            sc = -abs(p - target) * 0.8
            if left in CLAUSE_END:
                sc += 6
            if right == " ":
                sc += 4
            if left == " ":
                sc += 3
            if right in PARTICLE:
                sc += 2
            if any(text[:p].endswith(x) for x in HONORIFIC_ENDS):
                sc += 5
            if re.match(r"[\u3041-\u30fa]", left) and KANJI.match(right):
                sc += 3
            if left.isdigit() or right.isdigit():
                sc -= 6
            if KANJI.match(left) and KANJI.match(right):
                sc -= 8
            if re.match(r"[\u30a1-\u30fa]", left) and re.match(r"[\u30a1-\u30fa]", right):
                sc -= 8
            if right in "ゃゅょっャュョッ" or left in "ゃゅょっャュョッ":
                sc -= 12
            if sc > best_score:
                best, best_score = p, sc
        if best is None:
            best = min(n - 1, max(prev + 1, int(round(target))))
        parts.append(text[prev:best].strip())
        prev = best
    parts.append(text[prev:].strip())
    return parts


def group_pairs(C, J):
    """Monotonic time-overlap groups: returns [(ci_start, ci_end, ji_start, ji_end)]."""
    groups, i, j = [], 0, 0
    while i < len(C) and j < len(J):
        if J[j]["end"] <= C[i]["start"] + 1:
            j += 1
            continue
        if C[i]["end"] <= J[j]["start"] + 1:
            i += 1
            continue
        si, sj, ci, cj = i, j, i, j
        end = max(C[i]["end"], J[j]["end"])
        while True:
            moved = False
            if cj + 1 < len(J) and J[cj + 1]["start"] < end - 1:
                cj += 1
                end = max(end, J[cj]["end"])
                moved = True
            if ci + 1 < len(C) and C[ci + 1]["start"] < end - 1:
                ci += 1
                end = max(end, C[ci]["end"])
                moved = True
            if not moved:
                break
        groups.append((si, ci, sj, cj))
        i, j = ci + 1, cj + 1
    return groups


def _width(s):
    w = 0.0
    for ch in s:
        w += 1.0 if ord(ch) > 0x2000 else 0.5
    return w


def ann_x(ann, jp_text, jp_x):
    if ann.get("words") and jp_text:
        w = ann["words"][0]
        idx = jp_text.find(w)
        if idx >= 0:
            lw = _width(jp_text)
            start = 960 - lw * JP_FS / 2
            cx = start + (_width(jp_text[:idx]) + _width(w) / 2) * JP_FS
            return int(max(30, min(1890, cx)))
    if ann.get("x") is not None and jp_x is not None:
        return int(max(30, min(1890, 960 - _width(jp_text) * JP_FS / 2 + (ann["x"] - jp_x))))
    return 960


def merge_bilingual(base, foreign, annotations=(), base_lang="zh", foreign_lang="ja",
                    op_limit_ms=100000):
    """Align foreign dialogue/annotations onto base cues.

    base:  [{'id','start','end','text'}]  (timeline authority, already cleaned base text)
    foreign: [{'start','end','text','x'}] (dialogue only)
    annotations: [{'start','end','text','x','words'?}]
    Returns {'foreign': {base_id: text}, 'annotations': [...], 'stats': {...}}
    """
    C = sorted(base, key=lambda x: (x["start"], x["end"]))
    J = sorted(foreign, key=lambda x: (x["start"], x["end"]))
    A = sorted(annotations, key=lambda x: (x["start"], x["end"]))
    jp_of = {}
    groups = group_pairs(C, J)
    n_11 = n_1n = n_n1 = n_nm = 0
    for si, ci, sj, cj in groups:
        cl, jl = C[si:ci + 1], J[sj:cj + 1]
        texts = [x["text"] for x in jl]
        if len(cl) == len(jl):
            n_11 += len(cl)
            for k, c in enumerate(cl):
                jp_of[c["id"]] = texts[k]
        elif len(jl) == 1:
            n_1n += 1
            parts = split_foreign(texts[0], len(cl), [max(1, c["end"] - c["start"]) for c in cl])
            for k, c in enumerate(cl):
                if parts[k]:
                    jp_of[c["id"]] = parts[k]
        elif len(cl) == 1:
            n_n1 += 1
            jp_of[cl[0]["id"]] = dedupe(texts)
        else:
            n_nm += 1
            joined = dedupe(texts)
            parts = split_foreign(joined, len(cl), [max(1, c["end"] - c["start"]) for c in cl])
            for k, c in enumerate(cl):
                if parts[k]:
                    jp_of[c["id"]] = parts[k]

    # base cues still without foreign text: borrow an unused foreign event whose centre is close
    from collections import Counter
    used = Counter(jp_of.values())
    avail = Counter(j["text"] for j in J)
    for c in C:
        if c["id"] in jp_of:
            continue
        mid = (c["start"] + c["end"]) / 2
        cands = [j for j in J if avail[j["text"]] > used[j["text"]]]
        cands.sort(key=lambda j: abs((j["start"] + j["end"]) / 2 - mid))
        if cands and abs((cands[0]["start"] + cands[0]["end"]) / 2 - mid) < 4000:
            jp_of[c["id"]] = cands[0]["text"]
            used[cands[0]["text"]] += 1

    # OP/ED: base cue is Japanese lyrics -> reuse base text
    if op_limit_ms and foreign_lang.startswith("ja"):
        for c in C:
            if c["start"] > op_limit_ms:
                continue
            cn_txt = TAG.sub("", c["text"])
            if not KANA.search(cn_txt):
                continue
            jp = jp_of.get(c["id"])
            if not jp or difflib.SequenceMatcher(None, jp, cn_txt, autojunk=False).ratio() < 0.5:
                jp_of[c["id"]] = cn_txt

    # annotations attach to the nearest base cue
    ann_out = []
    for a in A:
        if not C:
            continue
        cmid = (a["start"] + a["end"]) / 2
        c = min(C, key=lambda x: abs((x["start"] + x["end"]) / 2 - cmid))
        x = ann_x(a, jp_of.get(c["id"], ""), None)
        ann_out.append({"start": c["start"], "end": c["end"], "text": a["text"], "x": x, "y": ANN_Y})

    stats = {"base": len(C), "foreign_in": len(J), "foreign_out": len(jp_of), "annotations": len(ann_out),
             "1:1": n_11, "1:N": n_1n, "N:1": n_n1, "N:M": n_nm}
    return {"foreign": jp_of, "annotations": ann_out, "stats": stats}
