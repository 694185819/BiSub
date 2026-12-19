# -*- coding: utf-8 -*-
"""asr_env.py - put the pip-installed CUDA DLLs on PATH so CTranslate2 can use the GPU."""
import glob
import os
import site


def nvidia_dirs():
    dirs = []
    for sp in (site.getusersitepackages(), *site.getsitepackages()):
        base = os.path.join(sp, "nvidia")
        if os.path.isdir(base):
            dirs += glob.glob(os.path.join(base, "**", "bin"), recursive=True)
            dirs += glob.glob(os.path.join(base, "**", "lib"), recursive=True)
    return sorted(set(dirs))


def prepend():
    ds = nvidia_dirs()
    for d in ds:
        os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
        try:
            os.add_dll_directory(d)
        except Exception:
            pass
    return ds
