import json
import os
import subprocess
import sys
import time

core = r"I:\BiSub\core"
env = dict(os.environ)
env["PYTHONPATH"] = core
env["PYTHONIOENCODING"] = "utf-8"
env["HF_HUB_OFFLINE"] = "1"
p = subprocess.Popen([sys.executable, "-u", "-m", "bsub.sidecar"], stdin=subprocess.PIPE,
                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env,
                     cwd=core, encoding="utf-8")


def call(argv):
    t0 = time.time()
    p.stdin.write(json.dumps({"id": 1, "argv": argv}) + "\n")
    p.stdin.flush()
    line = p.stdout.readline()
    dt = time.time() - t0
    r = json.loads(line)
    print("%.1fs ok=%s" % (dt, r.get("ok")), (r.get("out") or "")[:120].replace("\n", " "), (r.get("err") or "")[:200])
    return r


proj = r"I:\BiSub\dev\merge01.bsub.json"
args = ["relisten", proj, "--ids", "e-0003", "--mode", "per-cue", "--track-id", "ext-1", "--lang", "ja"]
call(args)
call(args)
call(args)
p.stdin.close()
p.wait(timeout=20)
print("exit", p.returncode)
