# -*- coding: utf-8 -*-
"""Project model: a JSON document with media info, tracks (main + secondary) and bindings."""
import json
import os
import time

VERSION = 1


def new_project(media_path=None, duration=0, language="ja", audio_track=0):
    return {
        "version": VERSION,
        "createdAt": int(time.time() * 1000),
        "media": {"path": media_path or "", "audioTrack": audio_track, "duration": duration},
        "tracks": [
            {"id": "main", "role": "main", "language": language, "name": "主轨", "segments": []},
        ],
        "bindings": [],
        "asr": {"engine": "faster-whisper", "model": "large-v3", "language": language,
                "recipe": "raw", "hotwords": []},
        "overrides": [],
    }


def track(project, tid="main"):
    for t in project.get("tracks", []):
        if t["id"] == tid:
            return t
    return None


def ensure_track(project, tid="ext-1", role="secondary", language="zh", name="副轨"):
    t = track(project, tid)
    if t is None:
        t = {"id": tid, "role": role, "language": language, "name": name, "segments": []}
        project.setdefault("tracks", []).append(t)
    return t


def next_seg_id(project, prefix="s"):
    ids = set()
    for t in project.get("tracks", []):
        for s in t.get("segments", []):
            ids.add(s.get("id"))
    n = 1
    while True:
        cand = "%s-%04d" % (prefix, n)
        if cand not in ids:
            return cand
        n += 1


def normalize_project(project):
    """Sort segments by start; ensure stable ids; clamp invalid times."""
    for t in project.get("tracks", []):
        segs = t.get("segments", [])
        segs.sort(key=lambda s: (s.get("start", 0), s.get("end", 0)))
        for i, s in enumerate(segs):
            if not s.get("id"):
                s["id"] = next_seg_id(project, "s")
            s["start"] = max(0, int(round(s.get("start", 0))))
            s["end"] = max(s["start"], int(round(s.get("end", 0))))
            s["text"] = s.get("text", "")
    return project


def load(path):
    return json.load(open(path, "r", encoding="utf-8"))


def save(project, path):
    normalize_project(project)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(project, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)
    return path
