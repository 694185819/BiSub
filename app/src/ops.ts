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
  return {
    ...first,
    start: first.start,
    end: last.end,
    text: sorted.map((s) => s.text).filter(Boolean).join(' '),
  }
}

/** Find the cue containing time t (with a small inner margin) for splitting. */
export function findCueAt(segs: Seg[], t: number, margin = 40): Seg | null {
  for (const s of segs) {
    if (t > s.start + margin && t < s.end - margin) return s
  }
  return null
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
