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
    """Usable models (status=ready only) for a language, best fit first.

    Only actually usable models are "recommended"; experimental/planned entries
    stay in the registry (for档案) but never appear as a recommendation.
    """
    reg = registry or load_registry()
    rank = {"best": 0, "good": 1, "ok": 2, "fair": 3, "poor": 9}
    cands = []
    for m in reg.get("models", []):
        if m.get("status") != "ready":
            continue
        fit = (m.get("langFit") or {}).get(language)
        if fit is None:
            continue
        cands.append((rank.get(fit, 5), m))
    cands.sort(key=lambda x: x[0])
    return [m for _, m in cands]
