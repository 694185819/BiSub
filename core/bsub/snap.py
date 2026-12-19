# -*- coding: utf-8 -*-
"""Snap cue start/end to speech boundaries detected by Silero VAD (faster-whisper's VAD)."""
from .media import ensure_wav, read_wav


def speech_intervals(project, track_id="main"):
    """Return [(start_ms, end_ms), ...] speech intervals for the project's audio track."""
    from faster_whisper.vad import get_speech_timestamps, VadOptions
    media = project["media"]["path"]
    tn = project["media"].get("audioTrack", 0)
    wav = ensure_wav(media, tn)
    pcm, sr = read_wav(wav)
    opts = VadOptions(threshold=0.5, min_speech_duration_ms=100, min_silence_duration_ms=200,
                      speech_pad_ms=30)
    ts = get_speech_timestamps(pcm, opts, sampling_rate=sr)
    return [(int(x["start"]) * 1000 // sr, int(x["end"]) * 1000 // sr) for x in ts]


def sync_offset(project, track_id="main", search_ms=3000, step_ms=50):
    """Find a global constant offset that best aligns the cue track to VAD speech intervals.

    ffsubsync/alass-style idea: score = how much of the (shifted) subtitle time lands on speech.
    Returns {'shift': best_ms, 'score': best_overlap_ms, 'score0': overlap at 0, 'total': cue_ms}.
    """
    ints = speech_intervals(project, track_id)
    t = None
    for tr in project.get("tracks", []):
        if tr["id"] == track_id:
            t = tr
            break
    if t is None:
        raise ValueError("track not found: %s" % track_id)
    cues = sorted((int(s["start"]), int(s["end"])) for s in t["segments"])
    if not cues or not ints:
        return {"shift": 0, "score": 0, "score0": 0, "total": 0}

    def score(d):
        total = 0
        j = 0
        for a, b in cues:
            a += d
            b += d
            while j < len(ints) and ints[j][1] <= a:
                j += 1
            k = j
            while k < len(ints) and ints[k][0] < b:
                total += max(0, min(b, ints[k][1]) - max(a, ints[k][0]))
                k += 1
        return total

    best_d, best_s = 0, score(0)
    for d in range(-int(search_ms), int(search_ms) + 1, max(1, int(step_ms))):
        sc = score(d)
        if sc > best_s:
            best_d, best_s = d, sc
    total = sum(b - a for a, b in cues)
    return {"shift": best_d, "score": best_s, "score0": score(0), "total": total}


def apply_offset(project, shift_ms):
    """Shift every track (main/secondary/annotation) by a constant number of milliseconds."""
    n = 0
    for tr in project.get("tracks", []):
        for s in tr.get("segments", []):
            ns = max(0, int(s["start"]) + shift_ms)
            ne = max(ns + 1, int(s["end"]) + shift_ms)
            s["start"], s["end"] = ns, ne
            n += 1
    return n


def snap_voice(project, track_id="main", ids=None, max_shift=700):
    """Grow/shrink cues (default: all in track) to the speech boundaries around them.

    Only boundaries within `max_shift` ms of the current edge are accepted; the result is
    clamped to neighbours (no overlap) and mirrored onto bound cues / annotations.
    Returns a list of {id, oldStart, oldEnd, newStart, newEnd}.
    """
    t = None
    for tr in project.get("tracks", []):
        if tr["id"] == track_id:
            t = tr
            break
    if t is None:
        raise ValueError("track not found: %s" % track_id)
    ints = speech_intervals(project, track_id)
    segs = t["segments"]
    sel = [s for s in segs if (not ids or s["id"] in ids)]
    bound_by_main = {}
    for bd in project.get("bindings", []) or []:
        if bd.get("main"):
            bound_by_main.setdefault(bd["main"], set()).add(bd.get("ext"))
    changes = []
    for s in sel:
        a, b = int(s["start"]), int(s["end"])
        ov = [iv for iv in ints if iv[1] > a and iv[0] < b]
        if ov:
            ns = min(iv[0] for iv in ov)
            ne = max(iv[1] for iv in ov)
        else:
            near = [iv for iv in ints if iv[1] > a - max_shift and iv[0] < b + max_shift]
            if not near:
                continue
            best = min(near, key=lambda iv: abs(iv[0] - a) + abs(iv[1] - b))
            ns, ne = best
        if abs(ns - a) > max_shift:
            ns = a
        if abs(ne - b) > max_shift:
            ne = b
        # neighbour clamps
        prev_end, next_start = 0, None
        for o in segs:
            if o is s:
                continue
            if o["start"] < a:
                prev_end = max(prev_end, o["end"])
            else:
                next_start = o["start"] if next_start is None else min(next_start, o["start"])
        ns = max(ns, prev_end)
        if next_start is not None:
            ne = min(ne, next_start)
        if ne - ns < 50 or (ns == a and ne == b):
            continue
        old_a, old_b = a, b
        s["start"], s["end"] = int(ns), int(ne)
        ids_other = set(bound_by_main.get(s["id"], set()))
        for tr in project.get("tracks", []):
            if tr["id"] == track_id:
                continue
            for o in tr.get("segments", []):
                if o["id"] in ids_other or (tr.get("role") == "annotation" and o["start"] == old_a and o["end"] == old_b):
                    o["start"], o["end"] = int(ns), int(ne)
        changes.append({"id": s["id"], "oldStart": old_a, "oldEnd": old_b,
                        "newStart": int(ns), "newEnd": int(ne)})
    return changes
