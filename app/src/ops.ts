// Pure subtitle-editing helpers shared by the renderer (and testable with plain Node).
export type Seg = { id: string; start: number; end: number; text: string; words?: any[] }

/** Split a cue text at a time ratio: prefer a space boundary (word languages), else a character boundary. */
export function splitSegmentText(text: string, ratio: number): [string, string] {
  if (!text) return ['', '']
  if (text.includes(' ')) {
    const parts = text.split(' ')
    const total = text.length
    let acc = 0
    let cut = 1
    for (let k = 0; k < parts.length - 1; k++) {
      acc += parts[k].length + 1
      if (acc / total >= ratio) { cut = k + 1; break }
      cut = k + 1
    }
    cut = Math.max(1, Math.min(parts.length - 1, cut))
    return [parts.slice(0, cut).join(' '), parts.slice(cut).join(' ')]
  }
  if (text.length <= 1) return [text, '']
  let idx = Math.round(text.length * ratio)
  idx = Math.max(1, Math.min(text.length - 1, idx))
  return [text.slice(0, idx), text.slice(idx)]
}

/** Merge consecutive cues: keep the first id/start, take the last end, join texts with a space. */
export function mergeSegments(picked: Seg[]): Seg {
  const sorted = [...picked].sort((a, b) => a.start - b.start)
  const first = sorted[0]
  const last = sorted[sorted.length - 1]
  const merged: Seg = {
    ...first,
    start: first.start,
    end: last.end,
    text: sorted.map((s) => s.text).filter(Boolean).join(' '),
  }
  // 合并后文字变了：原来的行内 override 文本 (raw) 不再对应，丢掉
  delete (merged as any).raw
  return merged
}

/** Find the cue containing time t (with a small inner margin) for splitting. */
export function findCueAt(segs: Seg[], t: number, margin = 40): Seg | null {
  for (const s of segs) {
    if (t > s.start + margin && t < s.end - margin) return s
  }
  return null
}

/** Clamp a view range [s,e] (ms) into [0,dur] keeping the span between 300 ms and the duration. */
export function normView(s: number, e: number, dur: number): { s: number; e: number } {
  if (!dur || dur <= 0) return { s: 0, e: 0 }
  const span = Math.max(300, Math.min(dur, e - s))
  const ns = Math.max(0, Math.min(dur - span, s))
  return { s: ns, e: ns + span }
}

/** Aegisub-ish default zoom for a cue: about 4x its length (min 4 s), cue centred. */
export function cueView(seg: { start: number; end: number }, dur: number): { s: number; e: number } {
  const d = Math.max(1, seg.end - seg.start)
  const span = Math.max(4000, d * 4)
  const pad = (span - d) / 2
  return normView(seg.start - pad, seg.end + pad, dur)
}

/** Zoom a view around an anchor pixel, keeping the time under the cursor fixed. */
export function zoomView(v: { s: number; e: number }, frac: number, factor: number, dur: number): { s: number; e: number } {
  const span0 = Math.max(1, v.e - v.s)
  const anchor = v.s + frac * span0
  const span = Math.max(300, Math.min(dur, span0 * factor))
  const ns = Math.max(0, Math.min(dur - span, anchor - frac * span))
  return { s: ns, e: ns + span }
}

/** Mirror a changed cue's start/end onto its bound cue in the other language track (bindings),
 *  and onto annotation cues that used to share the same times. Mutates `p`, returns updates count. */
export function syncBoundTimes(p: any, trackId: string, segId: string, oldStart: number, oldEnd: number): number {
  const t0 = (p.tracks || []).find((t: any) => t.id === trackId)
  const s = t0?.segments?.find((x: any) => x.id === segId)
  if (!s) return 0
  const otherIds = new Set<string>()
  for (const b of p.bindings || []) {
    if (b.main === segId) otherIds.add(b.ext)
    if (b.ext === segId) otherIds.add(b.main)
  }
  let n = 0
  for (const t of p.tracks || []) {
    if (t.id === trackId) continue
    for (const o of t.segments || []) {
      if (otherIds.has(o.id)) { o.start = s.start; o.end = s.end; n++ }
      else if (t.role === 'annotation' && o.start === oldStart && o.end === oldEnd) { o.start = s.start; o.end = s.end; n++ }
    }
  }
  return n
}

/** Clamp an edge time so the cue cannot overlap its neighbours in the same track. */
export function clampEdge(segs: Seg[], id: string, edge: 'start' | 'end', ms: number): number {
  const cur = segs.find((s) => s.id === id)
  if (!cur) return ms
  if (edge === 'start') {
    let min = 0
    for (const s of segs) if (s.id !== id && s.start < cur.start) min = Math.max(min, s.end)
    return Math.max(min, Math.min(ms, cur.end - 20))
  }
  let max = Number.MAX_SAFE_INTEGER
  for (const s of segs) if (s.id !== id && s.start > cur.start) max = Math.min(max, s.start)
  return Math.min(max, Math.max(ms, cur.start + 20))
}

/** Snap a time to the nearest candidate within tolerance (cue boundaries / playhead). */
export function snapTime(ms: number, candidates: number[], tol: number): number {
  let best = ms
  let bd = tol
  for (const c of candidates) {
    const d = Math.abs(c - ms)
    if (d <= bd) { bd = d; best = c }
  }
  return best
}

/** Span of ASR word timestamps near a cue (for the "use word timing to fix start/end" option). */
export function wordsSpan(words: any[], seg: { start: number; end: number }, margin = 150): { start: number; end: number } | null {
  const ws = (words || []).filter((w) => {
    if (typeof w.s !== 'number' || typeof w.e !== 'number') return false
    const mid = (w.s + w.e) / 2
    return mid >= seg.start - margin && mid <= seg.end + margin
  })
  if (!ws.length) return null
  const a = Math.max(0, Math.round(Math.min(...ws.map((w) => w.s))))
  const b = Math.round(Math.max(...ws.map((w) => w.e)))
  if (b <= a) return null
  return { start: a, end: b }
}

const PUNCT = /[\s、。！？!?…‥・—ー~～「」『』（）()"♪,.';:※⋯\u3000]/g
export function normText(s: string): string {
  return (s || '').replace(PUNCT, '')
}

/** Similarity in [0,1] between two cue texts (punctuation/space-insensitive, Levenshtein). */
export function similarity(a: string, b: string): number {
  const x = normText(a), y = normText(b)
  if (!x && !y) return 1
  if (!x || !y) return 0
  const m = x.length, n = y.length
  let prev: number[] = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    const cur: number[] = [i]
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return 1 - prev[n] / Math.max(m, n)
}
