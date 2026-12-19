import sys, time, traceback
sys.path.insert(0, r"I:\BiSub\core")
from bsub import asr_env
asr_env.prepend()
from bsub.media import read_wav
from faster_whisper import WhisperModel

model_id = sys.argv[1]
out = open(sys.argv[2], "w", encoding="utf-8")
def log(*a):
    print(*a, file=out, flush=True)

try:
    t0 = time.time()
    pcm, sr = read_wav(r"C:\Users\Administrator\Documents\deepseek-harness\default-workspace\gs\asr\gangsta01.wav")
    log("model:", model_id)
    m = WhisperModel(model_id, device=sys.argv[3] if len(sys.argv) > 3 else "cuda", compute_type=sys.argv[4] if len(sys.argv) > 4 else "int8")
    log("loaded %.1fs" % (time.time() - t0))
    chunk = pcm[int(94 * sr):int(112 * sr)]
    segs, info = m.transcribe(chunk, language="ja", beam_size=5, vad_filter=True, condition_on_previous_text=False, temperature=0.0, word_timestamps=True)
    for s in segs:
        log("%7.2f-%7.2f %s" % (94 + s.start, 94 + s.end, s.text[:60]))
    log("total %.1fs" % (time.time() - t0))
except Exception as e:
    log("ERROR:", repr(e)[:800])
    log(traceback.format_exc()[-1500:])
out.close()
