# -*- coding: utf-8 -*-
"""Model capability registry (models/registry.json)."""
import json
import os

from .project import VERSION  # noqa: F401  (re-export convenience)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REGISTRY_PATH = os.path.join(ROOT, "models", "registry.json")


def load_registry(path=None):
    p = path or os.environ.get("BSUB_MODELS") or REGISTRY_PATH
    with open(p, "r", encoding="utf-8") as f:
        return json.load(f)


def recommend(language, registry=None):
    """Return ordered model records for a language, best fit first, ready ones first."""
    reg = registry or load_registry()
    rank = {"best": 0, "good": 1, "ok": 2, "fair": 3, "poor": 9}
    cands = []
    for m in reg.get("models", []):
        fit = (m.get("langFit") or {}).get(language)
        if fit is None:
            continue
        cands.append((0 if m.get("status") == "ready" else 1, rank.get(fit, 5), m))
    cands.sort(key=lambda x: (x[0], x[1]))
    return [m for _, _, m in cands]
