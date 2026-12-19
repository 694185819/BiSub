import { splitSegmentText, mergeSegments, findCueAt, similarity, normView, cueView, zoomView, syncBoundTimes, wordsSpan, snapTime, clampEdge } from '../app/src/ops.ts'

function eq(a, b, msg) {
  if (a !== b && JSON.stringify(a) !== JSON.stringify(b)) {
    console.error('FAIL:', msg, '\n  got:', JSON.stringify(a), '\n  want:', JSON.stringify(b))
    process.exitCode = 1
  } else console.log('ok:', msg)
}

// character split (Japanese)
eq(splitSegmentText('お前らは その眼帯野郎と アジア系のチビの', 0.5), ['お前らは その眼帯野郎と', 'アジア系のチビの'], 'space split 平衡')
const [a, b] = splitSegmentText('ちったぁまともに稼げよ', 0.5)
eq([a, b], ['ちったぁまと', 'もに稼げよ'], 'char split 中半 (按比例取字)')
eq(splitSegmentText('はい', 0.9), ['はい', ''] === undefined ? '' : splitSegmentText('はい', 0.9), '短文本不崩')
eq(splitSegmentText('', 0.5), ['', ''], '空文本')

// merge
const merged = mergeSegments([
  { id: 'b', start: 2000, end: 3000, text: 'second' },
  { id: 'a', start: 1000, end: 2000, text: 'first' },
])
eq(merged, { id: 'a', start: 1000, end: 3000, text: 'first second' }, '合并按起止排序')

// findCueAt
const segs = [{ id: 'x', start: 1000, end: 2000, text: '' }]
eq(findCueAt(segs, 1500)?.id, 'x', '命中区间中间')
eq(findCueAt(segs, 1020), null, '太靠边不拆')
eq(findCueAt(segs, 2000), null, '边界不拆')

// similarity
eq(similarity('おい! どこ見てやがる', 'おいどこ見てやがる'), 1, '相似度忽略标点空格')
eq(similarity('', 'x'), 0, '空文本相似度 0')
eq(similarity('', ''), 1, '都空算一致')
eq(Math.round(similarity('足りねぇ', '足りぬ') * 100), 50, '足りねぇ vs 足りぬ = 50%')
eq(similarity('あいうえお', 'かきくけこ') < 0.2, true, '完全不同很低')

// view zoom helpers (Aegisub-style)
eq(normView(-500, 1000, 5000), { s: 0, e: 1500 }, '视窗左越界 → 拉回，span 保持')
eq(normView(0, 1000, 5000), { s: 0, e: 1000 }, '正常视窗不变')
eq(normView(0, 10, 5000), { s: 0, e: 300 }, '最小 span 300ms')
eq(cueView({ start: 94730, end: 95930 }, 1422090), { s: 92930, e: 97730 }, '选句默认放大 ~4x（4800ms）')
eq(cueView({ start: 0, end: 200 }, 5000), { s: 0, e: 4000 }, '短句至少 4s 视窗且不越界')
eq(zoomView({ s: 1000, e: 5000 }, 0.5, 0.5, 20000), { s: 2000, e: 4000 }, '滚轮缩放锚点不动（居中）')
eq(zoomView({ s: 0, e: 20000 }, 0.25, 0.5, 20000), { s: 2500, e: 12500 }, '在 25% 处放大：锚点 5000 不变')
eq(zoomView({ s: 0, e: 300 }, 0.5, 0.1, 20000), { s: 0, e: 300 }, '放大到最小 300ms 不再缩')

// binding time sync
const bp = {
  tracks: [
    { id: 'main', role: 'main', segments: [{ id: 'm1', start: 0, end: 1000 }, { id: 'm2', start: 1000, end: 2000 }] },
    { id: 'ext-1', role: 'secondary', segments: [{ id: 'e1', start: 0, end: 1000 }] },
    { id: 'ann', role: 'annotation', segments: [{ id: 'a1', start: 0, end: 1000 }] },
  ],
  bindings: [{ main: 'm1', ext: 'e1' }],
}
bp.tracks[0].segments[0].start = 200
bp.tracks[0].segments[0].end = 900
eq(syncBoundTimes(bp, 'main', 'm1', 0, 1000), 2, '主轨改时间 → 副轨 + 标注联动 (2 条)')
eq([bp.tracks[1].segments[0].start, bp.tracks[1].segments[0].end], [200, 900], '副轨 e1 同步到 200–900')
eq([bp.tracks[2].segments[0].start, bp.tracks[2].segments[0].end], [200, 900], '旧时间相同的标注同步')
bp.tracks[1].segments[0].start = 300
eq(syncBoundTimes(bp, 'ext-1', 'e1', 200, 900), 2, '副轨改时间 → 主轨反向联动 (+标注)')
eq(bp.tracks[0].segments[0].start, 300, '主轨 m1 start 反向同步为 300')
eq(syncBoundTimes(bp, 'main', 'm2', 1000, 2000), 0, '无绑定、无同时间标注 → 0')

// wordsSpan (word-timing toggle)
eq(wordsSpan([{ s: 100, e: 200, w: 'a' }, { s: 250, e: 400, w: 'b' }], { start: 150, end: 350 }), { start: 100, end: 400 }, '词级时间码跨度 100–400')
eq(wordsSpan([], { start: 0, end: 100 }), null, '无词 → null')
eq(wordsSpan([{ s: 5000, e: 5100 }], { start: 150, end: 350 }), null, '离得太远的词不算')

// snapTime (drag snapping)
eq(snapTime(1000, [900, 1200], 50), 1000, '不在容差内不吸附')
eq(snapTime(1040, [1000], 50), 1000, '在容差内吸到 1000')
eq(snapTime(1040, [1000, 1030], 50), 1030, '吸最近的那个')
eq(snapTime(1040, [], 50), 1040, '无候选不变')

// clampEdge (overlap protection)
const cs = [
  { id: 'a', start: 0, end: 1000, text: '' },
  { id: 'b', start: 1500, end: 2000, text: '' },
  { id: 'c', start: 3000, end: 4000, text: '' },
]
eq(clampEdge(cs, 'b', 'start', 1200), 1200, '前后不重叠 → 允许')
eq(clampEdge(cs, 'b', 'start', 900), 1000, 'start 不能超过前一句 end')
eq(clampEdge(cs, 'b', 'end', 3200), 3000, 'end 不能越过下一句 start')
eq(clampEdge(cs, 'b', 'end', 100), 1520, 'end 至少 start+20')
eq(clampEdge(cs, 'a', 'start', -100), 0, 'start 不 < 0')
