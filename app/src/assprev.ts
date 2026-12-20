// 由当前工程生成一份 ASS 文本，交给 libass（JASSUB）做和 Aegisub 一致的预览渲染。
// 关键点：seg.raw 保留了原 ASS 行内的 override 标签（\c / \1c / \pos / \fad / \b / \i / \N ...）。

export const ASS_STYLE_FIELDS = [
  'Name', 'Fontname', 'Fontsize', 'PrimaryColour', 'SecondaryColour', 'OutlineColour', 'BackColour',
  'Bold', 'Italic', 'Underline', 'StrikeOut', 'ScaleX', 'ScaleY', 'Spacing', 'Angle', 'BorderStyle',
  'Outline', 'Shadow', 'Alignment', 'MarginL', 'MarginR', 'MarginV', 'Encoding',
] as const

const STYLE_DEFAULTS: any = {
  Fontname: 'Microsoft YaHei', Fontsize: '40', PrimaryColour: '&H00FFFFFF', SecondaryColour: '&H000000FF',
  OutlineColour: '&H00000000', BackColour: '&H64000000', Bold: '0', Italic: '0', Underline: '0',
  StrikeOut: '0', ScaleX: '100', ScaleY: '100', Spacing: '0', Angle: '0', BorderStyle: '1', Outline: '2',
  Shadow: '0', Alignment: '2', MarginL: '30', MarginR: '30', MarginV: '30', Encoding: '1',
}

function assTime(ms: number): string {
  const c = Math.max(0, Math.round((Number(ms) || 0) / 10))
  const cs = c % 100, s = Math.floor(c / 100) % 60, m = Math.floor(c / 6000) % 60, h = Math.floor(c / 360000)
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

function styleRow(name: string, st: any, alias?: Record<string, string>): string {
  const out: string[] = []
  for (const f of ASS_STYLE_FIELDS) {
    let v = f === 'Name' ? name : (st?.[f] ?? STYLE_DEFAULTS[f] ?? '')
    if (f === 'Fontname' && alias && alias[String(v)]) v = alias[String(v)]
    out.push(String(v).replace(/[,\r\n]/g, ' '))
  }
  return 'Style: ' + out.join(',')
}

export function buildPreviewAss(project: any, outStyleIn: any, fontAlias?: Record<string, string>): string {
  if (!project) return ''
  const defs: any = project.styleDefs || {}
  const names = Object.keys(defs)
  const styleRows: string[] = []
  for (const n of names) styleRows.push(styleRow(n, defs[n], fontAlias))
  const mainDefault = names.includes('Default') ? 'Default' : (names[0] || 'Default')
  if (!names.length) styleRows.push(styleRow('Default', { ...STYLE_DEFAULTS, Fontsize: '65', Bold: '-1', Outline: '3' }))

  const os: any = outStyleIn || {}
  const subName = String(os.name || '副轨').replace(/[,\r\n]/g, ' ') || '副轨'
  styleRows.push(styleRow(subName, {
    ...STYLE_DEFAULTS,
    Fontname: os.fontname || 'Microsoft YaHei',
    Fontsize: os.fontsize ?? 40,
    PrimaryColour: os.primary || '&H00FFFFFF',
    OutlineColour: os.outlineColor || '&H00000000',
    Outline: os.outline ?? 2,
    Shadow: os.shadow ?? 0,
    Bold: os.bold ? '-1' : '0',
    Alignment: os.alignment ?? 2,
    MarginV: os.marginV ?? 20,
  }, fontAlias))

  const ev: string[] = []
  for (const tr of project.tracks || []) {
    if (tr.role !== 'main' && tr.role !== 'secondary') continue
    const isMain = tr.role === 'main'
    for (const s of tr.segments || []) {
      const hasText = (s.text || '') !== '' || (s.raw || '') !== ''
      if (!hasText) continue
      const stn = isMain ? (s.style && defs[s.style] ? s.style : mainDefault) : subName
      // raw = 原始 ASS 文本（带 override 标签，未编辑过才有）；改过文字的就用纯文本
      const txt = String(s.raw ?? s.text ?? '').replace(/\r/g, '').replace(/\n/g, '\\N')
      // 主副轨放同一 Layer：libass 的 Collisions 只在同一 layer 内做避让
      // （跨 layer 会叠在一起；Aegisub 里两条同时刻字幕能一上一下就是靠这个）
      ev.push(`Dialogue: 0,${assTime(s.start)},${assTime(s.end)},${stn},,0,0,0,,${txt}`)
    }
  }

  const head = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${Number(project.playResX) || 1920}`,
    `PlayResY: ${Number(project.playResY) || 1080}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'Collisions: Normal',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: ' + ASS_STYLE_FIELDS.join(', '),
    ...styleRows,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...ev,
    '',
  ]
  return head.join('\n')
}

// assemble（导出完整 ASS）里的样式 Fontname 是原始字体名（如 方正准圆_GBK），
// 但 JASSUB 这边按 queryLocalFonts / 主进程拿到的是字体内部 family 名（如 FZZhunYuan_GB18030）。
// 预览前把 [V4+ Styles] 的 Fontname 按 fontAlias 换掉，字形才找得到（否则中文全是豆腐块）。
export function applyFontAliasToAss(text: string, alias?: Record<string, string>): string {
  if (!text || !alias) return text
  const lines = text.split(/\r?\n/)
  let inStyles = false
  let cols: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]
    if (/^\s*\[/.test(ln)) { inStyles = /^\s*\[V4\+? Styles\]\s*$/i.test(ln); cols = []; continue }
    if (!inStyles) continue
    if (/^\s*Format:/i.test(ln)) { cols = ln.slice(ln.indexOf(':') + 1).split(',').map((s) => s.trim()); continue }
    if (/^\s*Style:/i.test(ln) && cols.length) {
      const p = ln.split(',')
      const idx = cols.indexOf('Fontname')
      if (idx >= 0 && idx < p.length) {
        const v = p[idx].trim()
        if (alias[v]) p[idx] = alias[v]
      }
      lines[i] = p.join(',')
    }
  }
  return lines.join('\n')
}
// libass 的 Collisions 是「先处理的占原位（下方），后来的被往上挤」。
// 导出的 ASS 里主轨在文件前面 → 主轨占最下、副轨被挤到上面（副上主下）。
// 用户要的是主上副下 → 预览时把副轨的 Dialogue 行挪到最前，让副轨占最下、主轨被挤到上面。
export function reorderSecondaryDialogueFirst(text: string, subName: string): string {
  if (!text || !subName) return text
  const lines = text.split(/\r?\n/)
  let inEvents = false
  const idxs: number[] = []
  const sec: string[] = []
  const rest: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]
    if (/^\s*\[/.test(ln)) { inEvents = /^\s*\[Events\]\s*$/i.test(ln); continue }
    if (inEvents && /^Dialogue:/i.test(ln)) {
      idxs.push(i)
      const st = (ln.split(',')[3] || '').trim()
      if (st === subName) sec.push(ln); else rest.push(ln)
    }
  }
  if (!sec.length) return text
  const merged = [...sec, ...rest]
  for (let k = 0; k < idxs.length; k++) lines[idxs[k]] = merged[k]
  return lines.join('\n')
}