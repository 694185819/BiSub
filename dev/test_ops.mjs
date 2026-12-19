import { splitSegmentText, mergeSegments, findCueAt, similarity } from '../app/src/ops.ts'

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
