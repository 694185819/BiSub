# -*- coding: utf-8 -*-
"""Resident sidecar: keeps Python (and the loaded ASR model) warm between UI requests.

Protocol (one JSON per line on stdin, one JSON per line on stdout):
  request : {"id": 1, "argv": ["relisten", "p.json", "--ids", "m-0001", ...]}
  response: {"id": 1, "ok": true, "out": "<json text>", "err": ""}

Commands are the same as `python -m bsub.cli ...`.  This avoids paying the ~13 s
Whisper model load on every relisten / transcribe call.
"""
import contextlib
import io
import json
import sys
import traceback


def main():
    from . import cli

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            argv = req.get("argv") or []
            outbuf = io.StringIO()
            errbuf = io.StringIO()
            ok, err = True, ""
            try:
                with contextlib.redirect_stdout(outbuf), contextlib.redirect_stderr(errbuf):
                    cli.main(argv)
            except SystemExit as e:
                if e.code not in (None, 0):
                    ok = False
                    err = str(e.code)
            except Exception:
                ok = False
                err = traceback.format_exc()[-2000:]
            if errbuf.getvalue().strip():
                err = (err.strip() + "\n" + errbuf.getvalue().strip())[-2000:]
            resp = {"id": rid, "ok": ok, "out": outbuf.getvalue().strip(), "err": err}
        except Exception:
            resp = {"id": rid, "ok": False, "out": "", "err": traceback.format_exc()[-2000:]}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
