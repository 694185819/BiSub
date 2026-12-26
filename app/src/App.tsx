import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { splitSegmentText, mergeSegments, findCueAt, similarity, normView, cueView, zoomView, syncBoundTimes, wordsSpan, snapTime, clampEdge } from './ops'
import JASSUB from 'jassub'
import jassubWorkerUrl from 'jassub/dist/worker/worker.js?worker&url'
import jassubWasmUrl from 'jassub/dist/wasm/jassub-worker.wasm?url'
import jassubWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker.js?url'
import jassubModernWasmUrl from 'jassub/dist/wasm/jassub-worker-modern.wasm?url'
import jassubModernWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker-modern.js?url'
import { buildPreviewAss, applyFontAliasToAss, reorderSecondaryDialogueFirst } from './assprev'

declare global {
  interface Window {
    bsub: any
  }
}

type Seg = { id: string; start: number; end: number; text: string; words?: any[]; flag?: string; orig?: string; style?: string; raw?: string }
type Track = { id: string; role: string; language: string; name: string; segments: Seg[]; source?: string }
type Project = {
  version: number
  media: { path?: string; audioTrack?: number; duration?: number; proxy?: string }
  tracks: Track[]
  bindings?: any[]
  asr?: { engine?: string; model?: string; language?: string; recipe?: string; hotwords?: string[] }
  overrides?: any[]
}

// 按字幕文本猜语言（导入时用；不再拿 UI 的 ASR 语言当主轨语言 → 中文字幕曾被标成 ja）
function guessLangFromSegs(arr: any[]): string {
  let kana = 0, han = 0, hangul = 0, latin = 0
  for (const s of (arr || []).slice(0, 800)) {
    for (const ch of String(s.text || '')) {
      const c = ch.codePointAt(0) || 0
      if (c >= 0x3040 && c <= 0x30ff) kana++
      else if (c >= 0x4e00 && c <= 0x9fff) han++
      else if (c >= 0xac00 && c <= 0xd7a3) hangul++
      else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) latin++
    }
  }
  if (hangul > 0 && hangul >= Math.max(kana, han, latin) * 0.5) return 'ko'
  if (kana > 0 && kana * 2 >= han) return 'ja'
  if (han > 0) return 'zh'
  if (latin > 0) return 'en'
  return ''
}

const DEFAULT_OUTSTYLE = { name: '副轨', fontname: 'Microsoft YaHei', fontsize: 40, primary: '&H00FFFFFF', outlineColor: '&H00000000', outline: 2, shadow: 0, bold: false, alignment: 2, marginV: 20 }

// 从本机字体（window.queryLocalFonts）里按 ASS 的 Fontname 找字体文件，喂给 libass。
// （JASSUB 自带的查询按 family 精确匹配，中方字体名常是中文 fullName，找不到 → 会变成豆腐块）
async function loadLocalFontsFor(names: string[]): Promise<{ fonts: Uint8Array[]; unmatched: string[]; alias: Record<string, string> }> {
  const q: any = (window as any).queryLocalFonts
  const fonts: Uint8Array[] = []
  const unmatched: string[] = []
  const alias: Record<string, string> = {}
  const norm = (s: any) => String(s ?? '').toLowerCase().replace(/[\s_\-()（）@]/g, '')
  const core = (s: string) => norm(s).replace(/(gbk|gb18030|gb2312|big5|win|w5|p)$/g, '')
  if (!names.length) return { fonts, unmatched, alias }
  if (q) {
    try {
      const fl: any[] = await q()
      const seen = new Set<string>()
      for (const name of names) {
        const n = norm(name), c = core(name)
        let cands = fl.filter((f) => norm(f.fullName) === n || norm(f.family) === n)
        if (!cands.length) cands = fl.filter((f) => norm(f.fullName).includes(c) || norm(f.family).includes(c))
        if (!cands.length && c.length >= 3) {
          const base = String(name).replace(/^@/, '').split(/[-_ ]/)[0]
          const bn = norm(base)
          if (bn.length >= 3) cands = fl.filter((f) => norm(f.family).startsWith(bn) || norm(f.fullName).startsWith(bn))
        }
        if (!cands.length) { unmatched.push(name); continue }
        if (cands[0] && cands[0].family) alias[name] = String(cands[0].family)
        for (const f of cands.slice(0, 16)) {
          const id = (f.fullName || '') + '|' + (f.style || '')
          if (seen.has(id)) continue
          seen.add(id)
          try { fonts.push(new Uint8Array(await (await f.blob()).arrayBuffer())) } catch { /* ignore */ }
        }
      }
      return { fonts, unmatched, alias }
    } catch (e) { console.warn('queryLocalFonts failed, fallback to main-process font loader', e) }
  }
  // queryLocalFonts 需要页面可见（窗口被遮挡/最小化/锁屏时会 SecurityError）→ 主进程兜底：字体注册表 + 字体文件
  try {
    const rows: any[] = await window.bsub.loadFonts(names)
    const byWant: Record<string, any[]> = {}
    for (const r of rows || []) (byWant[r.want] || (byWant[r.want] = [])).push(r)
    const seenFile = new Set<string>()
    for (const name of names) {
      const hits = byWant[name] || []
      if (!hits.length) { unmatched.push(name); continue }
      if (hits[0].family) alias[name] = hits[0].family
      for (const hit of hits) {
        if (seenFile.has(hit.file)) continue
        seenFile.add(hit.file)
        try { fonts.push(new Uint8Array(hit.data)) } catch { /* ignore */ }
      }
    }
  } catch (e) { console.warn('main-process font loader failed', e) }
  return { fonts, unmatched, alias }
}

// ---- ASS 样式 → CSS（让视频上的字幕预览按 ASS 样式渲染，接近 Aegisub 的预览）----
function assColorCss(v: any, fallback = 'rgba(255,255,255,1)'): string {
  if (v === undefined || v === null || v === '') return fallback
  let h = String(v).trim().replace(/^&?H/i, '').replace(/&$/, '')
  if (!/^[0-9a-fA-F]+$/.test(h)) return fallback
  if (h.length <= 6) h = '00' + h.padStart(6, '0')
  const n = parseInt(h, 16)
  const a = (n >>> 24) & 255, b = (n >>> 16) & 255, g = (n >>> 8) & 255, r = n & 255
  return `rgba(${r},${g},${b},${(1 - a / 255).toFixed(3)})`
}
function outStyleAsAss(o: any): any {
  return { Fontname: o.fontname, Fontsize: o.fontsize, PrimaryColour: o.primary, OutlineColour: o.outlineColor,
    Outline: o.outline, Shadow: o.shadow, Bold: o.bold ? '-1' : '0', Alignment: o.alignment, MarginV: o.marginV,
    MarginL: 30, MarginR: 30, BackColour: '&H64000000', Italic: '0', Spacing: '0' }
}
const FALLBACK_ASS_STYLE: any = { Fontname: 'Microsoft YaHei', Fontsize: 56, PrimaryColour: '&H00FFFFFF', OutlineColour: '&H00000000', BackColour: '&H64000000', Outline: 3, Shadow: 0, Bold: '-1', Italic: '0', Alignment: 2, MarginL: 30, MarginR: 30, MarginV: 30, Spacing: '0' }

function AssPreview(props: { main: any; ext: any; styleDefs: any; outStyle: any; w: number; h: number; playResX: number; playResY: number }) {
  const { w, h } = props
  if (!w || !h) return null
  const scale = Math.min(w / (props.playResX || 1920), h / (props.playResY || 1080))
  const defs = props.styleDefs || {}
  const ostyle = outStyleAsAss({ ...DEFAULT_OUTSTYLE, ...(props.outStyle || {}) })
  const mainStyle = (props.main && (defs[props.main.style] || defs.Default || defs[Object.keys(defs)[0] || ''])) || FALLBACK_ASS_STYLE
  const extStyle = (props.ext && props.ext.style && defs[props.ext.style]) || ostyle
  const lines: any[] = []
  if (props.ext && props.ext.text) lines.push({ key: 'ext', seg: props.ext, st: extStyle })
  if (props.main && props.main.text) lines.push({ key: 'main', seg: props.main, st: mainStyle })
  let bottomUsed = 0
  const items = lines.map((l: any) => {
    const st = l.st || FALLBACK_ASS_STYLE
    const fs = Number(st.Fontsize) || 40
    const align = Number(st.Alignment) || 2
    const hIdx = (align - 1) % 3
    const vIdx = Math.floor((align - 1) / 3)
    const marginV = (Number(st.MarginV) || 0) * scale
    const marginL = (Number(st.MarginL) || 0) * scale
    const marginR = (Number(st.MarginR) || 0) * scale
    const outline = Number(st.Outline) || 0
    const shadow = Number(st.Shadow) || 0
    const css: any = {
      fontFamily: `'${st.Fontname || 'Microsoft YaHei'}', "Microsoft YaHei", sans-serif`,
      fontSize: fs * scale, color: assColorCss(st.PrimaryColour, '#fff'), lineHeight: 1.15,
      fontWeight: String(st.Bold) === '-1' ? 700 : 400, fontStyle: String(st.Italic) === '-1' ? 'italic' : 'normal',
      paintOrder: 'stroke fill', whiteSpace: 'pre-wrap',
      WebkitTextStroke: outline > 0 ? `${(outline * scale).toFixed(2)}px ${assColorCss(st.OutlineColour, '#000')}` : undefined,
      letterSpacing: Number(st.Spacing) * scale || undefined,
      textShadow: shadow > 0 ? `${(shadow * scale).toFixed(1)}px ${(shadow * scale).toFixed(1)}px ${(shadow * scale).toFixed(1)}px ${assColorCss(st.BackColour, 'rgba(0,0,0,0.6)')}` : undefined,
    }
    const pos: any = { textAlign: (['left', 'center', 'right'] as const)[hIdx], paddingLeft: marginL, paddingRight: marginR }
    if (vIdx === 0) { pos.bottom = marginV + bottomUsed; bottomUsed += fs * scale * 1.2 }
    else if (vIdx === 2) pos.top = marginV
    else { pos.top = h / 2; pos.transform = 'translateY(-50%)' }
    return { ...l, css, pos }
  })
  return (
    <div className="assoverlay" style={{ width: w, height: h }}>
      {items.map((it: any) => (
        <div key={it.key} style={{ position: 'absolute', left: 0, right: 0, ...it.pos, ...it.css }}>{it.seg.text}</div>
      ))}
    </div>
  )
}

const PAD = (n: number, w = 2) => String(n).padStart(w, '0')
function fmt(ms: number) {
  ms = Math.max(0, Math.round(ms || 0))
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), ms3 = ms % 1000
  return `${PAD(h)}:${PAD(m)}:${PAD(s)}.${PAD(ms3, 3)}`
}
function fmtShort(ms: number) {
  return fmt(ms).replace(/^00:/, '')
}
function parseTime(v: string): number | null {
  const s = v.trim().replace(',', '.')
  let m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(s)
  if (m) return Math.round((+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000)
  m = /^(\d+):(\d+(?:\.\d+)?)$/.exec(s)
  if (m) return Math.round((+m[1] * 60 + +m[2]) * 1000)
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(+s * 1000)
  return null
}
function toSRT(segs: Seg[]) {
  const t = (ms: number) => { ms = Math.max(0, Math.round(ms)); const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), mil = ms % 1000; return `${PAD(h)}:${PAD(m)}:${PAD(s)},${PAD(mil, 3)}` }
  return segs.map((x, i) => `${i + 1}\n${t(x.start)} --> ${t(x.end)}\n${(x.text || '').replace(/\n/g, ' ')}\n`).join('\n')
}
function fmtAss(ms: number) { const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), cs = Math.floor((ms % 1000) / 10); return `${h}:${PAD(m)}:${PAD(s)}.${PAD(cs)}` }
function toASS(segs: Seg[], title = 'BiSub') {
  const hdr = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
ScaledBorderAndShadow: yes
Title: ${title}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: 中文,FZZhunYuan-M02,68,&H00FFFFFF,&H00020101,&H00020101,&H00000000,0,0,0,0,100,100,0,0,1,3.75,3.75,2,100,100,60,1
Style: 日文,ＤＦ華康ゴシック体W5,37,&H00FFFFFF,&H00000000,&H00000000,&H00000000,0,0,0,0,100,97,0,0,1,2.5,0,2,30,30,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
  return hdr + segs.map((x) => `Dialogue: 0,${fmtAss(x.start)},${fmtAss(x.end)},中文,,0,0,0,,${(x.text || '').replace(/\n/g, '\\N')}`).join('\n') + '\n'
}

const core = async (...args: string[]) => {
  const r = await window.bsub.runCore(args)
  if (!r.ok) throw new Error((r.stderr || r.error || ('core failed: ' + r.code)).slice(-600))
  return r.json
}

export default function App() {
  const [media, setMedia] = useState<{ path: string; duration: number; audioTracks: number; audioTrack: number; isProxy?: boolean } | null>(null)
  const [vidBox, setVidBox] = useState({ w: 0, h: 0 })
  const [jassReady, setJassReady] = useState(false)
  const [jassFail, setJassFail] = useState('')
  const [fontAlias, setFontAlias] = useState<Record<string, string>>({})
  const jassRef = useRef<any>(null)
  const jassCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const [project, setProject] = useState<Project | null>(null)
  const [activeTrack, setActiveTrack] = useState('main')
  const [selected, setSelected] = useState<string[]>([])
  const [currentMs, setCurrentMs] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [peaks, setPeaks] = useState<{ hz: number; duration: number; peaks: number[] } | null>(null)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  // 完成/失败等「非进行中」的提示：4 秒后自动消失
  // （否则 busy 一直留着 → 按钮的 disabled={!!busy} 就一直灰着，没法做第二次）
  useEffect(() => {
    if (!busy || busy.endsWith('…')) return
    const tm = setTimeout(() => setBusy((b) => (b === busy ? '' : b)), 4000)
    return () => clearTimeout(tm)
  }, [busy])
  const [model, setModel] = useState('large-v3')
  const [lang, setLang] = useState('ja')
  const [recipe, setRecipe] = useState('raw')
  const [onlyDiff, setOnlyDiff] = useState(true)
  const [fixTimes, setFixTimes] = useState(false)
  const [bilingualView, setBilingualView] = useState(false)
  const [view, setView] = useState<{ s: number; e: number } | null>(null)
  const [specMode, setSpecMode] = useState(false)
  const [specData, setSpecData] = useState<any | null>(null)
  const [hotwords, setHotwords] = useState('コルシカ,ウォリック,トワイライツ,ノーマル,タグ付き')
  const [models, setModels] = useState<any[]>([])
  const [recModels, setRecModels] = useState<string[]>([])
  const [relisten, setRelisten] = useState<{ results: any[]; trackId?: string } | null>(null)
  const [qaRes, setQaRes] = useState<any | null>(null)
  const [patchInfo, setPatchInfo] = useState<any | null>(null)
  const [abRes, setAbRes] = useState<any | null>(null)
  const [syncRes, setSyncRes] = useState<any | null>(null)
  const [showReplace, setShowReplace] = useState(false)
  const [showStyle, setShowStyle] = useState(false)
  const [findTxt, setFindTxt] = useState('')
  const [replTxt, setReplTxt] = useState('')
  const [reRegex, setReRegex] = useState(false)
  const [replaceMsg, setReplaceMsg] = useState('')
  const [autoSaved, setAutoSaved] = useState(false)
  const [projectPath, setProjectPath] = useState<string | null>(null)
  const [appVer, setAppVer] = useState('')
  const [appBuild, setAppBuild] = useState(0)
  const [upd, setUpd] = useState<any>(null)
  const [updPhase, setUpdPhase] = useState<'idle' | 'downloading' | 'ready' | 'error'>('idle')
  const [updMsg, setUpdMsg] = useState('')
  const [history, setHistory] = useState<Project[]>([])
  const [hip, setHip] = useState(-1)
  const [proxy, setProxy] = useState<string | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const upd = () => setVidBox((b) => (b.w === v.clientWidth && b.h === v.clientHeight ? b : { w: v.clientWidth, h: v.clientHeight }))
    upd()
    v.addEventListener('loadedmetadata', upd)
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(upd); ro.observe(v) }
    window.addEventListener('resize', upd)
    return () => { v.removeEventListener('loadedmetadata', upd); window.removeEventListener('resize', upd); if (ro) ro.disconnect() }
  }, [media])
  // 由工程生成 ASS（含行内 override 标签），交给 libass (JASSUB) 渲染 → 和 Aegisub 预览一致
  const previewAssBuilt = useMemo(
    () => (project ? buildPreviewAss(project, (project as any).outStyle || DEFAULT_OUTSTYLE, fontAlias) : ''),
    [project, fontAlias],
  )
  // 主轨有 ASS 模板时：预览直接用「导出的完整 ASS」的原文（core assemble 的结果，和「保存字幕/另存为」同一个函数）
  // → 显示 = Aegisub 打开那个文件的显示（样式/层级/标签/排序全来自同一份文本），不再自己拼一份预览 ASS。
  const [previewAssExport, setPreviewAssExport] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    const pr: any = project
    const src: string = pr?.tracks?.find((t: any) => t.role === 'main')?.source || ''
    if (!pr || !/\.ass$/i.test(src)) { setPreviewAssExport(null); return }
    const timer = setTimeout(async () => {
      try {
        const temp = pathsRef.current?.temp || 'C:/Windows/Temp'
        const tmpP = temp + '/bisub-prevproj.json'
        const stf = temp + '/bisub-prevstyle.json'
        const outAss = temp + '/bisub-prev.ass'
        await window.bsub.writeFile(tmpP, JSON.stringify(pr))
        await window.bsub.writeFile(stf, JSON.stringify(pr.outStyle || DEFAULT_OUTSTYLE))
        const args = ['assemble', tmpP, '--template', src, '--out', outAss, '--style-file', stf]
        const sec = pr.tracks.find((t: any) => t.role === 'secondary')
        if (sec) args.push('--secondary', sec.id)
        const r = await window.bsub.runCore(args)
        if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-300))
        const rr = await window.bsub.readFile(outAss)
        if (!cancelled && rr.ok) setPreviewAssExport(applyFontAliasToAss(rr.text, fontAlias))
      } catch (e: any) { console.log('preview assemble: ' + ((e && e.message) || e)) }
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [project, fontAlias])
  // 主上副下：预览时把副轨 Dialogue 挪前（libass 先处理的占下方）→ 副轨在下、主轨被挤到上面
  const previewAss = useMemo(
    () => reorderSecondaryDialogueFirst(previewAssExport ?? previewAssBuilt, ((project as any)?.outStyle || DEFAULT_OUTSTYLE).name || '副轨'),
    [previewAssExport, previewAssBuilt, project],
  )
  // 所选行对应的主轨样式（副轨样式对话框里「复制主轨」用）
  const selMainStyle = useMemo(() => {
    const prj: any = project
    if (!prj) return null
    const defs = prj.styleDefs || {}
    const trs = prj.tracks || []
    const mainTr = trs.find((t: any) => t.role === 'main') || trs[0]
    let sn = ''
    for (const id of selected) {
      let s: any = null
      let tr: any = null
      for (const t of trs) { const f = (t.segments || []).find((x: any) => x.id === id); if (f) { s = f; tr = t; break } }
      if (!s) continue
      if (tr.role === 'main') sn = s.style || ''
      else {
        const b = (prj.bindings || []).find((b: any) => b.ext === id || b.secondary === id)
        if (b) {
          const ms = (mainTr?.segments || []).find((x: any) => x.id === b.main)
          sn = ms?.style || ''
        }
      }
      if (sn) break
    }
    if (!sn) sn = defs.Default ? 'Default' : (Object.keys(defs)[0] || '')
    return (sn && defs[sn]) || null
  }, [project, selected])
  const previewAssRef = useRef(previewAss)
  previewAssRef.current = previewAss
  ;(window as any).__previewAss = previewAss
  useEffect(() => {
    const v = videoRef.current
    if (!media || !v) return
    const host = v.parentElement
    if (!host) return
    let dead = false
    let inst: any = null
    let poll: any = null
    let c: HTMLCanvasElement | null = null
    let metaTimer: any = null
    const start = () => {
      if (dead || inst) return
      // 每次重建 JASSUB 都用全新的 canvas（transferControlToOffscreen 后同一张 canvas 不能再用）
      c = document.createElement('canvas')
      c.className = 'jassub-canvas'
      host.appendChild(c)
      try {
      inst = new JASSUB({
        video: v, canvas: c, subContent: previewAssRef.current || '[Script Info]\n',
        workerUrl: jassubWorkerUrl, wasmUrl: jassubWasmUrl, wasmWorkerUrl: jassubWasmWorkerUrl,
        modernWasmUrl: jassubModernWasmUrl, modernWasmWorkerUrl: jassubModernWasmWorkerUrl,
        queryFonts: 'local',
        prescaleFactor: 4,
        // JASSUB/libass 没有跨字体 fallback：字体缺字形（如 方正准圆 缺半角片假名 ｯ ﾄｲﾚｯﾄ…）直接不画。
        // 设 defaultFont = 已加载的 MS Gothic（含假名）→ libass 在 glyph 缺失时拿它兜底（同 Aegisub 的 fallback）。
        defaultFont: 'MS Gothic',
      } as any)
      jassRef.current = inst
      ;(window as any).__jass = inst
      inst.ready.then(async () => {
        if (dead) return
        setJassReady(true)
        // 字体是异步载入的：载入后再强制重绘几帧，否则暂停时可能一直空着
        const kick = (ms: number) => setTimeout(() => {
          if (dead) return
          try {
            inst.manualRender({ mediaTime: v.currentTime, width: v.videoWidth, height: v.videoHeight }, true).then(() => console.log('jassub kick ok t=' + v.currentTime + ' w=' + v.videoWidth + ' h=' + v.videoHeight + ' vw=' + inst._videoWidth + ' vh=' + inst._videoHeight)).catch((e: any) => console.error('jassub kick', e && (e.name + ': ' + e.message) || e))
          } catch (e) { console.error('jassub kick sync', e) }
        }, ms)
        kick(500); kick(1500); kick(4000)
        // 暂停时也定时按当前时间重绘（防止字体异步加载/seek 后 rVFC 不再触发导致画面空着）
        poll = setInterval(() => {
          if (dead) return
          if (v.paused) { try { inst.manualRender({ mediaTime: v.currentTime, width: v.videoWidth, height: v.videoHeight }, true).catch(() => { /* ignore */ }) } catch { /* ignore */ } }
        }, 800)
        let fontsLoaded = false
        const doFonts = async () => {
          if (dead || fontsLoaded) return
          const prj: any = projectRef.current || {}
          const defs = prj.styleDefs || {}
          const fnames = Array.from(new Set<string>([
            ...Object.values(defs).map((s: any) => s && s.Fontname).filter(Boolean),
            (prj.outStyle && prj.outStyle.fontname) || DEFAULT_OUTSTYLE.fontname,
            // 兜底字体：中文字体缺半角片假名（ｯ ﾄｲﾚｯﾄﾍﾟｰﾊﾟｰ…）时 libass 用它们补字（Aegisub 的 fontconfig fallback 同理）
            'MS Gothic', 'Yu Gothic', 'Meiryo',
          ])) as string[]
          const fr = await loadLocalFontsFor(fnames)
          if (dead || fontsLoaded) return
          if (fr.fonts.length) await inst.renderer._loadInitialFonts(fr.fonts)
          fontsLoaded = true
          try { if (inst.__fontTimer) { clearInterval(inst.__fontTimer); inst.__fontTimer = null } } catch { /* ignore */ }
          setFontAlias((prev) => ({ ...prev, ...fr.alias }))
          console.log('jassub fonts add=' + fr.fonts.length + ' unmatched=' + fr.unmatched.join(','))
          console.log('jassub alias ' + JSON.stringify(fr.alias))
          kick(100)
        }
        try { await doFonts() } catch (e: any) { console.error('jassub fonts', e && (e.name + ': ' + e.message) || e) }
        // queryLocalFonts 在页面不可见时会抛 SecurityError → 等窗口可见再重试
        if (!fontsLoaded) inst.__fontTimer = setInterval(() => {
          if (document.visibilityState !== 'visible') return
          doFonts().catch((e: any) => console.error('jassub fonts retry', e && (e.name + ': ' + e.message) || e))
        }, 1500)
      }).catch((e: any) => { if (!dead) { setJassFail(String(e)); console.error('jassub ready', e) } })
      } catch (e: any) { setJassFail(String(e)); console.error('jassub init', e) }
    }
    // 视频还没 metadata（videoWidth=0）时不能建 JASSUB：此刻 resize 会按 0 尺寸 / NaN 算 → 画布之后会变成不透明黑
    // （从空白状态点「恢复自动保存」就是这种情况：media 一设就触发 effect，那时新 <video> 还没 metadata）
    const readyToStart = () => v.videoWidth > 0 && v.readyState >= 1
    if (readyToStart()) start()
    else {
      const onMeta = () => { v.removeEventListener('loadedmetadata', onMeta); if (readyToStart()) start() }
      v.addEventListener('loadedmetadata', onMeta)
      metaTimer = setInterval(() => { if (readyToStart()) { clearInterval(metaTimer); metaTimer = null; start() } }, 300)
    }
    return () => {
      dead = true
      if (poll) clearInterval(poll)
      if (metaTimer) clearInterval(metaTimer)
      try { if (jassRef.current?.__fontTimer) clearInterval(jassRef.current.__fontTimer) } catch { /* ignore */ }
      try { jassRef.current?.destroy?.() } catch { /* ignore */ }
      try { if (c) c.remove() } catch { /* ignore */ }
      jassRef.current = null
      setJassReady(false)
    }
  }, [media])
  useEffect(() => {
    const inst = jassRef.current
    if (!inst || !jassReady || !previewAss) return
    let cancelled = false
    ;(async () => {
      try {
        await inst.ready
        await inst.renderer.setTrack(previewAss)
        if (cancelled) return
        const v = videoRef.current
        if (v) await inst.manualRender({ mediaTime: v.currentTime, width: v.videoWidth, height: v.videoHeight }, true)
        console.log('jassub setTrack ok')
      } catch (e: any) { console.error('jassub setTrack async', e && (e.name + ': ' + e.message) || e) }
    })()
    return () => { cancelled = true }
  }, [previewAss, jassReady])
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const playingRef = useRef(false)
  const curRef = useRef(0)
  const selAnchor = useRef<string | null>(null)
  const dragSelRef = useRef<{ anchor: string; list: 'main' | 'active'; moved: boolean } | null>(null)
  const pathsRef = useRef<any>(null)
  const modeRef = useRef({ peaks: null as any, project: null as any, activeTrack: 'main', view: null as any, selected: [] as string[], spec: null as any, specMode: false })
  const specCacheRef = useRef<{ ref: any; canvas: HTMLCanvasElement } | null>(null)
  const projectRef = useRef<Project | null>(null)
  const mediaRef = useRef<any>(null)
  const dragRef = useRef<{ segId: string; edge: 'start' | 'end' } | null>(null)
  const activeTrackRef = useRef('main')
  const seekRef = useRef<(ms: number) => void>(() => {})
  const pendingSeekRef = useRef<number | null>(null)
  const stopAtRef = useRef<number | null>(null)
  const viewRef = useRef<{ s: number; e: number } | null>(null)
  const updateSegRef = useRef<(id: string, patch: Partial<Seg>) => void>(() => {})
  const selectedRef = useRef<string[]>([])

  useEffect(() => { projectRef.current = project }, [project])
  useEffect(() => { mediaRef.current = media }, [media])
  // 诊断用：F9 = 隐藏/显示 JASSUB 字幕画布（排查"黑块"到底是哪一层）
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== 'F9') return
      const c = document.querySelector('canvas.jassub-canvas') as HTMLElement | null
      if (c) c.style.display = c.style.display === 'none' ? '' : 'none'
      console.log('diag F9 jassub-canvas ' + (c ? (c.style.display === 'none' ? 'hidden' : 'shown') : 'none'))
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])
  useEffect(() => { activeTrackRef.current = activeTrack }, [activeTrack])
  useEffect(() => { viewRef.current = view }, [view])
  useEffect(() => { selectedRef.current = selected }, [selected])

  useEffect(() => { playingRef.current = playing }, [playing])
  useEffect(() => { curRef.current = currentMs }, [currentMs])
  useEffect(() => { modeRef.current = { peaks, project, activeTrack, view, selected, spec: specData, specMode } }, [peaks, project, activeTrack, view, selected, specData, specMode])

  useEffect(() => {
    window.bsub.paths().then((p: any) => {
      pathsRef.current = p
      const ap = (p.userData || p.temp || 'C:/Windows/Temp') + '/autosave.bsub.json'
      window.bsub.readFile(ap).then((r: any) => { if (r.ok && r.text && r.text.length > 50) setAutoSaved(true) }).catch(() => {})
    })
    ;(window as any).__bsub = { state: () => ({ project: projectRef.current, selected: selectedRef.current, view: viewRef.current }) }
    try { window.bsub.info?.().then((i: any) => { setAppVer(i?.version || ''); setAppBuild(Number(i?.build) || 0) }).catch(() => {}) } catch (e) { /* ignore */ }
    const tu = setTimeout(() => {
      try {
        window.bsub.checkUpdate?.().then((r: any) => { if (r?.ok && r.hasUpdate) setUpd(r) }).catch(() => {})
      } catch (e) { /* ignore */ }
    }, 1800)
    return () => clearTimeout(tu)
  }, [])

  useEffect(() => {
    core('models', '--lang', lang).then((d) => {
      setModels(d.models || [])
      // ★推荐 只标「当前语言下、本机实测可用(ready) 里排第一」的那一个
      setRecModels((d.recommend || []).slice(0, 1).map((m: any) => m.model).filter(Boolean))
    }).catch(() => {})
  }, [lang])

  const modelOptions = useMemo(() => {
    const map = new Map<string, any>()
    const usable = (s: string) => s === 'ready' || s === 'experimental'
    for (const m of models as any[]) if (m?.model && usable(m.status || '')) map.set(m.model, m)
    const extra = [
      { model: 'large-v3', status: 'ready' },
      { model: 'mobiuslabsgmbh/faster-whisper-large-v3-turbo', status: 'ready' },
      { model: 'kotoba-tech/kotoba-whisper-v2.0-faster', status: 'experimental' },
      { model: 'flyfront/anime-whisper-faster', status: 'experimental' },
    ]
    if (!map.size) for (const m of extra) map.set(m.model, m)
    return [...map.values()]
  }, [models])

  useEffect(() => {
    try { document.title = 'BiSub 双语字幕工作台 v' + (appVer || '') + (appBuild ? ' build ' + appBuild : '') + (projectPath ? ' — ' + projectPath.split(/[\\/]/).pop() : '') } catch (e) { /* ignore */ }
  }, [appVer, appBuild, projectPath])

  // autosave (debounced): recoverable after a crash; see restoreAutosave()
  const autoTimer = useRef<any>(null)
  const autosavePath = () => ((pathsRef.current?.userData || pathsRef.current?.temp || 'C:/Windows/Temp') + '/autosave.bsub.json')
  useEffect(() => {
    if (!project) return
    if (autoTimer.current) clearTimeout(autoTimer.current)
    autoTimer.current = setTimeout(() => {
      window.bsub.writeFile(autosavePath(), JSON.stringify(project)).then(() => setAutoSaved(true)).catch(() => {})
    }, 1000)
    return () => { if (autoTimer.current) clearTimeout(autoTimer.current) }
  }, [project])

  const mainTrack = useMemo(() => project?.tracks.find((t) => t.role === 'main') || project?.tracks[0], [project])
  const track = useMemo(() => project?.tracks.find((t) => t.id === activeTrack) || mainTrack, [project, activeTrack, mainTrack])
  const segs = track?.segments || []

  const mediaUrl = useMemo(() => {
    if (!media) return null
    const p = proxy || media.path
    return 'bsub-media://local/?p=' + encodeURIComponent(p)
  }, [media, proxy])

  const needsProxy = !!media && /\.(m2ts|m2t|ts|mkv|avi|mov|wmv|flv)$/i.test(media.path) && !proxy

  const activeSeg = useMemo(() => segs.find((s) => currentMs >= s.start && currentMs < s.end), [segs, currentMs])
  const extTrack = useMemo(() => project?.tracks.find((t) => t.role === 'secondary'), [project])
  const extByStart = useMemo(() => {
    const m = new Map<number, Seg>()
    for (const s of extTrack?.segments || []) if (!m.has(s.start)) m.set(s.start, s)
    return m
  }, [extTrack])
  const activeMainSeg = useMemo(() => mainTrack?.segments.find((s) => currentMs >= s.start && currentMs < s.end), [mainTrack, currentMs])
  const activePreviewExt = useMemo(() => extTrack?.segments.find((s) => currentMs >= s.start && currentMs < s.end), [extTrack, currentMs])
  // 已对齐 = 有绑定、且(>=80%的)副轨句与绑定主轨句起止完全一致 → 对齐按钮置灰显示「已对齐」
  const isAligned = useMemo(() => {
    if (!project || !extTrack?.segments?.length) return false
    const bds = project.bindings || []
    if (!bds.length) return false
    const mainById = new Map(mainTrack.segments.map((s) => [s.id, s]))
    const extById = new Map(extTrack.segments.map((s) => [s.id, s]))
    let ok = 0
    for (const b of bds) {
      const m = mainById.get(b.main); const e = extById.get(b.ext)
      if (m && e && m.start === e.start && m.end === e.end) ok++
    }
    return ok >= Math.max(1, Math.floor(extTrack.segments.length * 0.8))
  }, [project, extTrack, mainTrack])

  const pushHistory = useCallback((p: Project) => {
    setHistory((h) => { const nh = h.slice(0, hip + 1); nh.push(JSON.parse(JSON.stringify(p))); return nh.slice(-50) })
    setHip((i) => Math.min(i + 1, 49))
  }, [hip])

  const mutate = useCallback((fn: (p: Project) => void, snapshot = true) => {
    setProject((prev) => {
      if (!prev) return prev
      const next: Project = JSON.parse(JSON.stringify(prev))
      fn(next)
      if (snapshot) pushHistory(next)
      return next
    })
  }, [pushHistory])

  const undo = useCallback(() => {
    if (hip <= 0) return
    const i = hip - 1
    setProject(JSON.parse(JSON.stringify(history[i])))
    setHip(i)
  }, [hip, history])
  const redo = useCallback(() => {
    if (hip >= history.length - 1) return
    const i = hip + 1
    setProject(JSON.parse(JSON.stringify(history[i])))
    setHip(i)
  }, [hip, history])

  const autoProxy = useCallback(async (path: string, trackNo: number) => {
    if (!/\.(m2ts|m2t|ts|mkv|avi|mov|wmv|flv)$/i.test(path)) return
    try {
      const r = await window.bsub.runCore(['proxy', path, '--track', String(trackNo), '--video-track', '0'])
      if (r.ok && r.json?.proxy) setProxy(r.json.proxy)
    } catch (e) { /* proxy failure is non-fatal */ }
  }, [])

  const openMediaPath = useCallback(async (p: string, keepProject = false) => {
    setBusy('探测媒体…')
    setErr('')
    setProxy(null)
    try {
      const pr = await core('probe', p)
      const prj: Project = keepProject && project ? project : {
        version: 1, media: { path: p, audioTrack: 0, duration: pr.duration },
        tracks: [{ id: 'main', role: 'main', language: lang, name: '主轨', segments: [] }],
        bindings: [], asr: { engine: 'faster-whisper', model, language: lang, recipe: 'raw', hotwords: [] }, overrides: [],
      }
      prj.media = { ...prj.media, path: p, duration: pr.duration, audioTrack: prj.media?.audioTrack ?? 0 }
      setProject(prj)
      setActiveTrack('main')
      setSelected([])
      setView(null)
      setMedia({ path: p, duration: pr.duration, audioTracks: pr.audio.length, audioTrack: prj.media.audioTrack || 0 })
      setPeaks(null)
      autoProxy(p, prj.media.audioTrack || 0)
      setBusy('分析波形…')
      core('peaks', p, '--track', String(prj.media.audioTrack || 0), '--hz', '100').then((pk) => setPeaks(pk)).catch((e) => setErr(String(e))).finally(() => setBusy(''))
    } catch (e: any) {
      setErr(String(e))
      setBusy('')
    }
  }, [project, lang, model, autoProxy])

  const openMedia = useCallback(async () => {
    const p = await window.bsub.openMedia()
    if (p) await openMediaPath(p)
  }, [openMediaPath])

  const makeProxy = useCallback(async () => {
    if (!media) return
    setBusy('生成播放代理（FFmpeg 流拷贝，约 20–60 秒）…'); setErr('')
    try {
      const r = await window.bsub.runCore(['proxy', media.path, '--track', String(media.audioTrack), '--video-track', '0'])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      setProxy(r.json.proxy)
      setBusy('播放代理已就绪')
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [media])

  const runAlign = useCallback(async () => {
    const pr = projectRef.current
    if (!pr) return
    setBusy('双语对齐中…'); setErr('')
    try {
      const temp = pathsRef.current?.temp || 'C:/Windows/Temp'
      const pin = temp + '/bisub-align-in.json'
      const pout = temp + '/bisub-align-out.json'
      await window.bsub.writeFile(pin, JSON.stringify(pr))
      const r = await window.bsub.runCore(['align', pin, '--out', pout, '--op', '100'])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      const rr = await window.bsub.readFile(pout)
      if (!rr.ok) throw new Error(rr.error)
      setProject(JSON.parse(rr.text))
      setActiveTrack('main')
      setSelected([])
      const st = r.json?.stats || {}
      setBusy(`双语对齐完成：1:1=${st['1:1']} · 1:N=${st['1:N']} · N:1=${st['N:1']} · N:M=${st['N:M']} · 标注=${st.annotations}`)
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [])

  const importSubtitlePath = useCallback(async (p: string, role: 'auto' | 'main' | 'secondary' = 'auto') => {
    if (!p) return
    setBusy('读取字幕…')
    try {
      const res = await core('parse-sub', p)
      const all: any[] = res.segments || []
      const dialogue: any[] = res.dialogue || all
      const anns: any[] = res.annotations || []
      const styleDefs = (res as any).styleDefs || null
      const isBilingual = res.format === 'ass' && res.styles?.includes('中文') && res.styles?.includes('日文')
      let mainSegs: any[] = []
      let extSegs: any[] = []
      const guessLang = guessLangFromSegs(dialogue) || guessLangFromSegs(all) || ''
      let mainLang = guessLang || lang
      let extLang = guessLang || (lang === 'ja' ? 'zh' : 'ja')
      if (role === 'secondary') {
        extSegs = isBilingual
          ? all.filter((e) => e.style === '日文')
          : dialogue.map((e: any) => {
              const raw = all.find((x: any) => x.start === e.start && x.end === e.end)
              return { ...e, origText: raw?.text ?? e.text, ...(raw?.raw ? { raw: raw.raw } : {}) }
            })
        extLang = isBilingual ? 'ja' : (guessLangFromSegs(extSegs) || (lang === 'ja' ? 'ja' : lang))
      } else if (isBilingual) {
        mainSegs = all.filter((e) => e.style === '中文')
        extSegs = all.filter((e) => e.style === '日文')
        mainLang = 'zh'
        extLang = 'ja'
      } else {
        // 保留每条字幕的原始 ASS 样式名（预览按样式渲染 / 回写用）
        mainSegs = dialogue.map((e: any) => {
          if (e.style) return e
          const src = all.find((x: any) => x.start === e.start && x.end === e.end && x.style)
          return src ? { ...e, style: src.style, raw: src.raw } : e
        })
      }
      const toSegs = (arr: any[], prefix: string) => arr.map((e, i) => ({ id: `${prefix}-${PAD(i + 1, 4)}`, start: e.start, end: e.end, text: e.text, orig: e.origText ?? e.text, ...(e.style ? { style: e.style } : {}), ...(e.raw ? { raw: e.raw } : {}) }))
      let needAlign = false
      setProject((prev) => {
        const base: Project = prev || { version: 1, media: { path: '', duration: 0 }, tracks: [], bindings: [], asr: {}, overrides: [] }
        const next: Project = JSON.parse(JSON.stringify(base))
        if (styleDefs) { (next as any).styleDefs = styleDefs; (next as any).playResX = (res as any).playResX || 1920; (next as any).playResY = (res as any).playResY || 1080 }
        if (mainSegs.length) {
          let mt = next.tracks.find((t) => t.id === 'main')
          if (!mt) { mt = { id: 'main', role: 'main', language: mainLang, name: '主轨', segments: [] }; next.tracks.unshift(mt) }
          mt.language = mainLang
          mt.segments = toSegs(mainSegs, 'm')
          mt.source = p
        }
        if (extSegs.length) {
          next.tracks = next.tracks.filter((t) => t.id !== 'ext-1')
          next.tracks.push({ id: 'ext-1', role: 'secondary', language: extLang, name: '副轨', segments: toSegs(extSegs, 'e'), source: p })
        }
        if (anns.length) {
          next.tracks = next.tracks.filter((t) => t.id !== 'ann')
          next.tracks.push({ id: 'ann', role: 'annotation', language: extLang, name: '发音标注', source: p, segments: anns.map((a, i) => ({ id: `a-${PAD(i + 1, 4)}`, start: a.start, end: a.end, text: a.text, x: a.x ?? 960, y: a.y ?? 1050, ...(a.words ? { words: a.words } : {}) })) })
        }
        needAlign = extSegs.length > 0 && (next.tracks.find((t) => t.id === 'main')?.segments?.length || 0) > 0 && role !== 'auto'
        return next
      })
      if (needAlign) setTimeout(() => { void runAlign() }, 200)
      setRelisten(null); setQaRes(null); setPatchInfo(null); setAbRes(null)
      setTimeout(() => { if (projectRef.current) { setHistory([JSON.parse(JSON.stringify(projectRef.current))]); setHip(0) } }, 60)
    } catch (e: any) { setErr(String(e)) } finally { setBusy('') }
  }, [lang, runAlign])

  const importSubtitle = useCallback(async () => {
    const p = await window.bsub.openSubtitle()
    if (p) await importSubtitlePath(p, 'auto')
  }, [importSubtitlePath])

  const importSecondary = useCallback(async () => {
    const p = await window.bsub.openSubtitle()
    if (p) await importSubtitlePath(p, 'secondary')
  }, [importSubtitlePath])

  const saveProject = useCallback(async (opts?: { as?: boolean }) => {
    if (!project) return
    let p = opts?.as ? '' : (projectPath || '')
    if (!p) {
      p = (await window.bsub.saveFile({ title: opts?.as ? '工程另存为' : '保存工程', defaultPath: (media ? media.path.replace(/\.[^.]+$/, '') : 'project') + '.bsub.json', filters: [{ name: 'BiSub 工程', extensions: ['json'] }] })) || ''
      if (!p) return
    }
    const r = await window.bsub.writeFile(p, JSON.stringify(project, null, 1))
    if (r.ok) { setProjectPath(p); setBusy('已保存：' + p) }
    else setErr(r.error)
  }, [project, media, projectPath])

  const openProjectPath = useCallback(async (p: string) => {
    if (!p) return
    try {
      const r = await window.bsub.readFile(p)
      if (!r.ok) throw new Error(r.error)
      const prj = JSON.parse(r.text) as Project
      // 同一个媒体（如「恢复自动保存」）：不动 media / proxy，避免重建 JASSUB 和 video src 抖动
      const sameMedia = !!mediaRef.current && !!prj.media?.path && mediaRef.current.path === prj.media.path
      if (!sameMedia) {
        // 换工程时别把上一个媒体的 proxy 留着（否则 mediaUrl 会先用旧 proxy）
        setProxy(null)
        setPeaks(null)
      }
      setProject(prj)
      setActiveTrack('main')
      setSelected([])
      setProjectPath(p)
      setHistory([JSON.parse(JSON.stringify(prj))]); setHip(0)
      setRelisten(null); setQaRes(null); setPatchInfo(null); setAbRes(null); setSpecData(null)
      const firstSeg = (prj.tracks?.find((t: any) => t.role === 'main') || prj.tracks?.[0])?.segments?.[0]
      setView(firstSeg && prj.media?.duration ? cueView(firstSeg, prj.media.duration) : null)
      if (prj.media?.path) {
        setBusy('探测媒体…')
        const pr = await core('probe', prj.media.path)
        if (!sameMedia) {
          setMedia({ path: prj.media.path, duration: pr.duration, audioTracks: pr.audio.length, audioTrack: prj.media.audioTrack || 0 })
          autoProxy(prj.media.path, prj.media.audioTrack || 0)
          core('peaks', prj.media.path, '--track', String(prj.media.audioTrack || 0), '--hz', '100').then((pk) => setPeaks(pk)).catch(() => {})
        }
        setBusy('')
      }
    } catch (e: any) { setErr(String(e)) }
  }, [autoProxy])

  const restoreAutosave = useCallback(async () => {
    try {
      const r = await window.bsub.readFile(autosavePath())
      if (!r.ok) throw new Error(r.error)
      const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-restore.json'
      await window.bsub.writeFile(tmp, r.text)
      await openProjectPath(tmp)
      setProjectPath(null)
      setBusy('已恢复自动保存的工程')
    } catch (e: any) { setErr(String(e)) }
  }, [openProjectPath])

  const openProject = useCallback(async () => {
    const p = await window.bsub.openProject()
    if (p) await openProjectPath(p)
  }, [openProjectPath])

  useEffect(() => {
    window.bsub.onOpenPath(async (payload: any) => {
      try {
        if (payload?.media) await openMediaPath(payload.media)
        if (payload?.project) await openProjectPath(payload.project)
        if (payload?.sub) await importSubtitlePath(payload.sub)
        if (payload?.bilingual) setBilingualView(true)
        if (payload?.spec) setSpecMode(true)
        if (payload?.at) {
          const ms = Number(payload.at)
          pendingSeekRef.current = ms
          setTimeout(() => { if (pendingSeekRef.current === ms) seekRef.current(ms) }, 1200)
        }
      } catch (e: any) { setErr(String(e)) }
    })
  }, [openMediaPath, openProjectPath, importSubtitlePath])

  // 主轨模板回写 + 副轨追加到自定义样式的 assemble（保存/另存 ASS 用）
  const assembleAss = useCallback(async (template: string, outPath: string): Promise<any | null> => {
    const pr = projectRef.current
    if (!pr) return null
    try {
      const temp = pathsRef.current?.temp || 'C:/Windows/Temp'
      const tmp = temp + '/bisub-assemble.json'
      const stf = temp + '/bisub-outstyle.json'
      await window.bsub.writeFile(tmp, JSON.stringify(pr))
      const st = (pr as any).outStyle || DEFAULT_OUTSTYLE
      await window.bsub.writeFile(stf, JSON.stringify(st))
      const args = ['assemble', tmp, '--template', template, '--out', outPath, '--style-file', stf]
      const sec = pr.tracks.find((t: any) => t.role === 'secondary')
      if (sec) args.push('--secondary', sec.id)
      const r = await window.bsub.runCore(args)
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      return r.json
    } catch (e: any) { setErr(String(e)); return null }
  }, [])

  // 模板回写：以原 ASS 文件为模板 → 按 orig 文本/时间匹配每一行 → 只改时间+文本，保留每条样式/标签
  const writeBackTemplate = useCallback(async (target: string): Promise<any | null> => {
    const pr = projectRef.current
    if (!pr) return null
    try {
      const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-writeback.json'
      await window.bsub.writeFile(tmp, JSON.stringify(pr))
      const r = await window.bsub.runCore(['writeback', target, '--project', tmp, '--track', activeTrackRef.current || 'main', '--write'])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      return r.json
    } catch (e: any) { setErr(String(e)); return null }
  }, [])

  const writeSubTo = useCallback(async (p: string, kind: 'srt' | 'ass'): Promise<boolean> => {
    if (!project || !track) return false
    try {
      if (kind === 'srt') {
        const r = await window.bsub.writeFile(p, toSRT(track.segments))
        if (!r.ok) throw new Error(r.error)
      } else if (track.source && /\.ass$/i.test(track.source)) {
        // 源是 ASS：复制原文件当模板 → 主轨模板回写(保留每行样式) + 副轨追加进自定义样式
        const rr = await window.bsub.readFile(track.source)
        if (!rr.ok) throw new Error(rr.error)
        await window.bsub.writeFile(p, rr.text)
        const wb = await assembleAss(p, p)
        if (!wb) throw new Error('模板回写失败')
      } else {
        const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-export.json'
        await window.bsub.writeFile(tmp, JSON.stringify(project))
        const sec = project.tracks.find((t) => t.role === 'secondary')?.id || ''
        const cargs = ['export', tmp, '--format', 'ass', '--out', p, '--title', 'BiSub']
        if (sec) cargs.push('--secondary', sec)
        const r = await window.bsub.runCore(cargs)
        if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      }
      return true
    } catch (e: any) { setErr(String(e)); return false }
  }, [project, track, assembleAss])

  const doExport = useCallback(async (kind: 'srt' | 'ass') => {
    if (!project || !track) return
    const p = await window.bsub.saveFile({ title: '导出 ' + kind.toUpperCase(), defaultPath: (media ? media.path.replace(/\.[^.]+$/, '') : 'subtitle') + (kind === 'srt' ? '.srt' : '.ass'), filters: [{ name: kind.toUpperCase(), extensions: [kind] }] })
    if (!p) return
    if (await writeSubTo(p, kind)) setBusy('已导出：' + p)
  }, [project, track, media, writeSubTo])

  // 字幕另存为：一个对话框，按扩展名决定格式（.ass / .srt）
  const saveSubtitleAs = useCallback(async () => {
    if (!project || !track) return
    const src = track.source || ''
    const base = src ? src.replace(/\.[^.]+$/, '') : (media ? media.path.replace(/\.[^.]+$/, '') : 'subtitle')
    const p = await window.bsub.saveFile({ title: '字幕另存为', defaultPath: base + '-另存.ass', filters: [{ name: 'ASS 字幕 (*.ass)', extensions: ['ass'] }, { name: 'SRT 字幕 (*.srt)', extensions: ['srt'] }] })
    if (!p) return
    const kind: 'srt' | 'ass' = /\.srt$/i.test(p) ? 'srt' : 'ass'
    if (await writeSubTo(p, kind)) setBusy('字幕已另存为：' + p)
  }, [project, track, media, writeSubTo])

  const runASR = useCallback(async () => {
    if (!media) return
    setBusy('ASR 转写中（可能需 1-3 分钟）…'); setErr('')
    try {
      const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-asr.json'
      const r = await window.bsub.runCore(['transcribe', media.path, '--track', String(media.audioTrack), '--lang', lang, '--model', model, '--hotwords', hotwords, '--recipe', recipe, '--out', tmp])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      const prj: Project = r.json.project
      setProject(prj)
      setActiveTrack('main')
      setSelected([])
      setHistory([]); setHip(-1)
      setBusy(`ASR 完成：${prj.tracks[0].segments.length} 条`)
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [media, lang, model, hotwords, recipe])

  // ASR 的目标轨：若当前轨语言与识别语言不符（双语双列里选的是中文主轨、识别语言是 ja），
  // 自动改用语言匹配的轨（副轨·日文），并把选区 id 映射过去（bindings / 同 start）
  const asrTargetSelection = useCallback((): { trackId: string; ids: string[] } => {
    const pr = projectRef.current
    const sel = selectedRef.current
    const act = pr?.tracks.find((t) => t.id === activeTrackRef.current) || pr?.tracks?.[0]
    if (!pr || !act) return { trackId: activeTrackRef.current, ids: sel }
    const lc = (t: any) => String(t.language || '').toLowerCase()
    let target: any = act
    if (lc(act) !== String(lang || '').toLowerCase()) {
      const alt = pr.tracks.find((t: any) => t.role !== 'annotation' && (t.segments?.length || 0) > 0 && lc(t) === String(lang || '').toLowerCase())
      if (alt) target = alt
    }
    if (target.id === act.id) return { trackId: act.id, ids: sel }
    const out: string[] = []
    for (const id of sel) {
      if (target.segments.some((x: any) => x.id === id)) { out.push(id); continue }
      const s = (act.segments || []).find((x: any) => x.id === id)
      if (!s) continue
      const bd = (pr.bindings || []).find((b: any) => b.main === id || b.ext === id)
      let cand = bd ? target.segments.find((x: any) => x.id === (bd.main === id ? bd.ext : bd.main)) : null
      if (!cand) cand = target.segments.find((x: any) => x.start === s.start)
      if (cand) out.push(cand.id)
    }
    return { trackId: target.id, ids: out }
  }, [lang])

  const relistenSel = useCallback(async (mode: 'per-cue' | 'range') => {
    if (!project || !selected.length) return
    const tgt = asrTargetSelection()
    if (!tgt.ids.length) { setBusy('所选行在语言匹配（' + lang + '）的轨上没找到对应句'); return }
    const ids = tgt.ids
    setBusy(mode === 'per-cue' ? '重听所选（逐条）…' : '整段重听…'); setErr('')
    try {
      const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-rt.json'
      await window.bsub.writeFile(tmp, JSON.stringify(project))
      const r = await window.bsub.runCore(['relisten', tmp, '--ids', ids.join(','), '--mode', mode, '--lang', lang, '--model', model, '--hotwords', hotwords, '--recipe', recipe, '--track-id', tgt.trackId])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      setRelisten({ results: r.json.results || [], trackId: tgt.trackId })
    } catch (e: any) { setErr(String(e)) } finally { setBusy('') }
  }, [project, selected, lang, model, hotwords, recipe, asrTargetSelection])

  const runQa = useCallback(async (withAsr = false) => {
    const pr = projectRef.current
    if (!pr) return
    setBusy('检查中…'); setErr('')
    try {
      const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-qa.json'
      await window.bsub.writeFile(tmp, JSON.stringify(pr))
      const args = ['qa', tmp, '--track', activeTrack]
      let qaTrackId = activeTrack
      let selIds: string[] = selectedRef.current || []
      if (withAsr) {
        const tgt = asrTargetSelection()
        if (!tgt.ids.length) { setBusy('先选中要校对的行，再点「校对(识别)」'); return }
        qaTrackId = tgt.trackId
        selIds = tgt.ids
        args[3] = tgt.trackId
        args.push('--asr', '--asr-all', '--ids', tgt.ids.join(','), '--model', model, '--lang', lang, '--recipe', recipe)
      }
      const r = await window.bsub.runCore(args)
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      // 选了行 → 只显示所选行的检查结果；没选行才算全轨结构检查
      const sset = new Set(selIds)
      const structural = (r.json.structural || []).filter((f: any) => !sset.size || sset.has(f.id))
      setQaRes({ structural, asr: r.json.asr || null, trackId: qaTrackId, scoped: sset.size > 0 })
      setBusy('检查完成：' + (sset.size ? '所选行 ' : '') + '结构 ' + structural.length + ' 条' + (r.json.asr ? ' · 识别 ' + r.json.asr.length + ' 条' : ''))
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [activeTrack, model, lang, recipe, asrTargetSelection])

  const runCompare = useCallback(async () => {
    const pr = projectRef.current
    if (!pr) return
    const tgt = asrTargetSelection()
    if (!tgt.ids.length) { setBusy('先选中要比较的行'); return }
    setBusy('A/B 识别对比中…'); setErr('')
    try {
      const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-ab.json'
      await window.bsub.writeFile(tmp, JSON.stringify(pr))
      const recipes = recipe === 'raw' ? 'raw,loudnorm' : `raw,${recipe}`
      const r = await window.bsub.runCore(['compare', tmp, '--ids', tgt.ids.join(','), '--recipes', recipes, '--track-id', tgt.trackId, '--model', model, '--lang', lang, '--hotwords', hotwords])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      setAbRes(r.json)
      setBusy('A/B 对比完成')
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [recipe, model, lang, hotwords, asrTargetSelection])

  // 重排所选分句：把所选主轨句绑定的副轨文本合回一段，再按主轨字数自动重新分句
  const runResplit = useCallback(async () => {
    const pr = projectRef.current
    if (!pr) return
    const ids = selectedRef.current || []
    if (ids.length < 2) { setBusy('先在列表里选多条主轨句（Shift 多选），再点「重排所选」'); return }
    setBusy('重排所选分句…'); setErr('')
    try {
      const temp = pathsRef.current?.temp || 'C:/Windows/Temp'
      const pin = temp + '/bisub-resplit.json'
      const pout = temp + '/bisub-resplit-out.json'
      await window.bsub.writeFile(pin, JSON.stringify(pr))
      const mainId = pr.tracks.find((t: any) => t.role === 'main')?.id || 'main'
      const r = await window.bsub.runCore(['resplit', pin, '--track', mainId, '--ids', ids.join(','), '--weight', 'chars', '--out', pout])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      const rr = await window.bsub.readFile(pout)
      if (!rr.ok) throw new Error(rr.error)
      setProject(JSON.parse(rr.text))
      setBusy('已重排所选分句：' + (r.json.changed || 0) + ' 条副轨句')
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [])

  const runSyncOffset = useCallback(async () => {
    const pr = projectRef.current
    if (!pr) return
    setBusy('整体对轴评分中…'); setErr('')
    try {
      const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-sync.json'
      await window.bsub.writeFile(tmp, JSON.stringify(pr))
      const r = await window.bsub.runCore(['sync-offset', tmp, '--track', activeTrack])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      setSyncRes(r.json)
      setBusy('对轴评分完成：建议偏移 ' + (r.json.shift || 0) + ' ms')
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [activeTrack])

  const applySyncOffset = useCallback(async () => {
    const pr = projectRef.current
    if (!pr || !syncRes) return
    try {
      const tmp = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-sync.json'
      const pout = (pathsRef.current?.temp || 'C:/Windows/Temp') + '/bisub-sync-out.json'
      await window.bsub.writeFile(tmp, JSON.stringify(pr))
      const r = await window.bsub.runCore(['sync-offset', tmp, '--track', activeTrack, '--apply', '--out', pout])
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      const rr = await window.bsub.readFile(pout)
      if (!rr.ok) throw new Error(rr.error)
      setProject(JSON.parse(rr.text))
      setSyncRes(null)
      setBusy('已整体平移 ' + (r.json.shift || 0) + ' ms')
    } catch (e: any) { setErr(String(e)) }
  }, [activeTrack, syncRes])

  const runSnapVoice = useCallback(async () => {
    const pr = projectRef.current
    if (!pr) return
    setBusy('贴语音（VAD）…'); setErr('')
    try {
      const temp = pathsRef.current?.temp || 'C:/Windows/Temp'
      const pin = temp + '/bisub-snap-in.json'
      const pout = temp + '/bisub-snap-out.json'
      await window.bsub.writeFile(pin, JSON.stringify(pr))
      const args = ['snap-voice', pin, '--track', activeTrack, '--out', pout]
      if (selectedRef.current.length) args.push('--ids', selectedRef.current.join(','))
      const r = await window.bsub.runCore(args)
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      const rr = await window.bsub.readFile(pout)
      if (!rr.ok) throw new Error(rr.error)
      setProject(JSON.parse(rr.text))
      setBusy('贴语音完成：调整 ' + (r.json.count || 0) + ' 条')
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [activeTrack])

  const togglePending = useCallback(() => {
    if (!selected.length) return
    mutate((p) => {
      const t = p.tracks.find((x) => x.id === activeTrack) || p.tracks[0]
      const picked = t.segments.filter((s) => selected.includes(s.id))
      const anyNot = picked.some((s) => s.flag !== 'pending')
      for (const s of picked) { if (anyNot) s.flag = 'pending'; else delete s.flag }
    })
  }, [selected, activeTrack, mutate])

  const applyHeard = useCallback((f: any) => {
    mutate((p) => {
      const t = p.tracks.find((x) => x.id === (qaRes as any)?.trackId) || p.tracks.find((x) => x.id === activeTrack) || p.tracks[0]
      const s = t.segments.find((x) => x.id === f.id)
      if (s && f.heard) s.text = f.heard
    })
    setQaRes((q: any) => q ? { ...q, asr: (q.asr || []).filter((x: any) => x.id !== f.id) } : q)
    setBusy('已采用识别文本')
  }, [activeTrack, mutate, qaRes])

  const runPatch = useCallback(async (write: boolean) => {
    const pr = projectRef.current
    if (!pr) return
    const tr = pr.tracks.find((t) => t.id === activeTrack) || pr.tracks[0]
    const target = tr?.source
    if (!target) { setBusy('这个工程没记录原字幕文件（用「导入字幕」从 ASS 进来才记录）'); return }
    setBusy(write ? '回写原 ASS…' : '回写预览…'); setErr('')
    try {
      const temp = pathsRef.current?.temp || 'C:/Windows/Temp'
      const tmp = temp + '/bisub-patch.json'
      await window.bsub.writeFile(tmp, JSON.stringify(pr))
      const style = tr.role === 'annotation' ? '发音标注' : tr.language === 'zh' ? '中文' : tr.language === 'ja' ? '日文' : (tr.name || '')
      const args = ['patch', target, '--project', tmp, '--track', tr.id, '--style', style]
      if (write) args.push('--write')
      const r = await window.bsub.runCore(args)
      if (!r.ok) throw new Error((r.stderr || r.error || '').slice(-600))
      if (write) { setPatchInfo(null); setBusy('已回写原 ASS' + (r.json.backup ? '（备份：' + r.json.backup + '）' : '（无改动）')) }
      else setPatchInfo({ ...r.json, style })
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [activeTrack])

  // 保存字幕：写回当前轨的源字幕文件（按源文件扩展名；先备份原文件成 .bak）；没有源文件 → 弹字幕另存为
  const saveSubtitle = useCallback(async () => {
    const pr = projectRef.current
    if (!pr) return
    const tr = pr.tracks.find((t) => t.id === activeTrack) || pr.tracks[0]
    const src = tr?.source
    if (!src) { void saveSubtitleAs(); return }
    setBusy('保存字幕…'); setErr('')
    try {
      const kind: 'srt' | 'ass' = /\.srt$/i.test(src) ? 'srt' : 'ass'
      if (kind === 'ass') {
        // ASS：主轨保留原文件每行样式 + 副轨追加进自定义样式；先自动备份
        const st = (pr as any).outStyle || DEFAULT_OUTSTYLE
        const r0 = await window.bsub.readFile(src)
        if (r0.ok) await window.bsub.writeFile(src + '.bak', r0.text)
        const wb = await assembleAss(src, src)
        if (wb) setBusy('已保存字幕（主轨原样式 + 副轨「' + st.name + '」）：' + src + (r0.ok ? '（备份：' + src + '.bak）' : ''))
      } else {
        const r = await window.bsub.readFile(src)
        if (r.ok) await window.bsub.writeFile(src + '.bak', r.text)
        if (await writeSubTo(src, kind)) setBusy('已保存字幕：' + src + (r.ok ? '（原文件备份：' + src + '.bak）' : ''))
        else setBusy('')
      }
    } catch (e: any) { setErr(String(e)); setBusy('') }
  }, [activeTrack, writeSubTo, saveSubtitleAs, assembleAss])

  const applyRelisten = useCallback((res: any, all: boolean) => {
    mutate((p) => {
      const t = p.tracks.find((x) => x.id === (relisten as any)?.trackId) || p.tracks.find((x) => x.id === activeTrack) || p.tracks[0]
      if (!t) return
      for (const r of relisten?.results || []) {
        if (!all && r.id !== res.id) continue
        const s = t.segments.find((x) => x.id === r.id)
        if (s && r.newText) {
          s.text = r.newText
          if (r.words?.length) s.words = r.words
          if (fixTimes) {
            const sp = wordsSpan(r.words, s)
            if (sp) {
              const os = s.start, oe = s.end
              s.start = sp.start; s.end = sp.end
              syncBoundTimes(p, t.id, s.id, os, oe)
            }
          }
        }
      }
    })
    if (all) setRelisten(null)
  }, [mutate, relisten, activeTrack, fixTimes])

  const genId = useCallback((segsArr: Seg[], prefix: string) => {
    let n = 1
    const ids = new Set(segsArr.map((s) => s.id))
    while (ids.has(`${prefix}-${PAD(n, 4)}`)) n++
    return `${prefix}-${PAD(n, 4)}`
  }, [])

  // 给没有副轨的主轨句创建一条副轨（同起止）并绑定：用于「双语双列」副轨空单元格直接输入 / 编辑盒副轨框
  const addSecondaryFor = useCallback((mainSeg: any, text: string) => {
    mutate((p) => {
      const et2 = p.tracks.find((t: any) => t.role === 'secondary')
      if (!et2) return
      if ((p.bindings || []).some((b: any) => b.main === mainSeg.id)) return
      const id = genId(et2.segments || [], 'e')
      et2.segments.push({ id, start: mainSeg.start, end: mainSeg.end, text })
      et2.segments.sort((a: any, b: any) => a.start - b.start)
      if (!p.bindings) p.bindings = []
      p.bindings.push({ main: mainSeg.id, ext: id })
    })
    setBusy('已新增一条副轨（同起止，已绑定）')
  }, [mutate, genId])

  const splitAtPlayhead = useCallback(() => {
    if (!project) return
    const t = curRef.current
    const tr = project.tracks.find((x) => x.id === activeTrack) || project.tracks[0]
    const target = findCueAt(tr.segments, t)
    if (!target) { setBusy('把播放头放在要拆分的字幕中间，再按 B'); return }
    mutate((p) => {
      const tr2 = p.tracks.find((x) => x.id === tr.id) || p.tracks[0]
      const i = tr2.segments.findIndex((s) => s.id === target.id)
      if (i < 0) return
      const s = tr2.segments[i]
      const ratio = Math.max(0.1, Math.min(0.9, (t - s.start) / (s.end - s.start)))
      const [a, b] = splitSegmentText(s.text, ratio)
      const newId = genId(tr2.segments, tr.id === 'main' ? 'm' : 'e')
      const sStyle = s.style ? { style: s.style } : {}
      tr2.segments.splice(i, 1,
        { id: s.id, start: s.start, end: Math.round(t), text: a, ...sStyle },
        { id: newId, start: Math.round(t), end: s.end, text: b, ...sStyle })
      // split the bound cue on the other track too (same text ratio)
      const bd = (p.bindings || []).find((x: any) => x.main === s.id || x.ext === s.id)
      if (bd) {
        const otherId = bd.main === s.id ? bd.ext : bd.main
        for (const tt of p.tracks) {
          if (tt.id === tr2.id) continue
          const k = tt.segments.findIndex((x: any) => x.id === otherId)
          if (k < 0) continue
          const es = tt.segments[k]
          const [ea, eb] = splitSegmentText(es.text || '', ratio)
          const eNewId = genId(tt.segments, tt.id === 'main' ? 'm' : 'e')
          const esStyle = es.style ? { style: es.style } : {}
          const esFirst = { ...es, start: s.start, end: Math.round(t), text: ea }
          delete (esFirst as any).raw
          tt.segments.splice(k, 1,
            esFirst,
            { id: eNewId, start: Math.round(t), end: s.end, text: eb, ...esStyle })
          if (bd.main === s.id) p.bindings.push({ main: newId, ext: eNewId })
          else p.bindings.push({ main: eNewId, ext: newId })
          break
        }
      }
    })
    setBusy('已拆分')
  }, [project, activeTrack, mutate, genId])

  const mergeSelected = useCallback(() => {
    if (!project || selected.length < 2) { setBusy('选中两条以上相邻字幕再按 C 合并'); return }
    mutate((p) => {
      const tr = p.tracks.find((x) => x.id === activeTrack) || p.tracks[0]
      const picked = tr.segments.filter((s) => selected.includes(s.id)).sort((a, b) => a.start - b.start)
      if (picked.length < 2) return
      const ids = new Set(picked.map((s) => s.id))
      const kept = mergeSegments(picked)
      tr.segments = [...tr.segments.filter((s) => !ids.has(s.id)), kept].sort((a, b) => a.start - b.start)
      // merge the bound cues on the other track as well, then re-bind
      const partnerIds = new Set<string>()
      for (const b of p.bindings || []) {
        if (ids.has(b.main)) partnerIds.add(b.ext)
        if (ids.has(b.ext)) partnerIds.add(b.main)
      }
      if (partnerIds.size) {
        let keptPartnerId: string | null = null
        for (const tt of p.tracks) {
          if (tt.id === tr.id) continue
          const ps = tt.segments.filter((x: any) => partnerIds.has(x.id)).sort((a: any, b: any) => a.start - b.start)
          if (!ps.length) continue
          const mp = mergeSegments(ps)
          mp.start = kept.start
          mp.end = kept.end
          keptPartnerId = mp.id
          tt.segments = [...tt.segments.filter((x: any) => !partnerIds.has(x.id)), mp].sort((a: any, b: any) => a.start - b.start)
          break
        }
        p.bindings = (p.bindings || []).filter((b: any) => !ids.has(b.main) && !ids.has(b.ext) && !partnerIds.has(b.main) && !partnerIds.has(b.ext))
        if (keptPartnerId) {
          if (tr.role === 'main') p.bindings.push({ main: kept.id, ext: keptPartnerId })
          else p.bindings.push({ main: keptPartnerId, ext: kept.id })
        }
      }
    })
    setSelected([])
    setBusy('已合并')
  }, [project, selected, activeTrack, mutate])

  const deleteSelected = useCallback(() => {
    if (!selected.length) return
    mutate((p) => {
      const t = p.tracks.find((x) => x.id === activeTrack) || p.tracks[0]
      t.segments = t.segments.filter((s) => !selected.includes(s.id))
    })
    setSelected([])
  }, [selected, activeTrack, mutate])

  const applySeek = useCallback((ms: number) => {
    const v = videoRef.current
    if (v) { try { v.currentTime = ms / 1000 } catch (e) { /* ignore */ } }
    curRef.current = ms
    setCurrentMs(ms)
  }, [])
  const seek = useCallback((ms: number) => {
    pendingSeekRef.current = null
    stopAtRef.current = null
    applySeek(ms)
  }, [applySeek])
  useEffect(() => { seekRef.current = applySeek }, [applySeek])

  // --- waveform rendering: zoomed view [view.s, view.e] (null = whole file) ---
  const draw = useCallback(() => {
    const c = canvasRef.current
    const mk = modeRef.current
    if (!c) return
    const dpr = window.devicePixelRatio || 1
    const w = c.clientWidth, h = c.clientHeight
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr) }
    const ctx = c.getContext('2d')!
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#0e1116'; ctx.fillRect(0, 0, w, h)
    const pk = mk.peaks
    const dur = mk.project?.media?.duration || pk?.duration || 0
    if (!pk || !dur) return
    const v = mk.view || { s: 0, e: dur }
    const span = Math.max(1, v.e - v.s)
    const xOf = (t: number) => ((t - v.s) / span) * w

    // time ruler
    const rulerH = 16
    ctx.fillStyle = '#161b22'; ctx.fillRect(0, 0, w, rulerH)
    const cands = [0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
    let step = 600
    for (const cd of cands) { if ((cd * 1000 / span) * w >= 90) { step = cd; break } }
    ctx.fillStyle = '#7b8794'; ctx.font = '10px Consolas, monospace'; ctx.textBaseline = 'top'
    for (let tt = Math.ceil(v.s / 1000 / step) * step; tt * 1000 < v.e; tt += step) {
      const x = xOf(tt * 1000)
      ctx.fillRect(Math.round(x), 0, 1, rulerH)
      const mm = Math.floor(tt / 60), ss = tt - mm * 60
      const lab = step < 1 ? `${mm}:${ss.toFixed(1).padStart(4, '0')}` : `${mm}:${String(Math.round(ss)).padStart(2, '0')}`
      ctx.fillText(lab, x + 4, 3)
    }

    const top = rulerH
    const inner = h - rulerH - 28
    const sp = mk.specMode ? mk.spec : null
    const useSpec = !!(sp && sp.cols && Math.abs((sp.s || 0) - v.s) < 1 && Math.abs((sp.e || 0) - v.e) < 1)
    if (useSpec) {
      // spectrogram heatmap (cached offscreen image per data object)
      if (!specCacheRef.current || specCacheRef.current.ref !== sp) {
        const oc = document.createElement('canvas')
        oc.width = sp.cols; oc.height = sp.bands
        const octx = oc.getContext('2d')!
        const im = octx.createImageData(sp.cols, sp.bands)
        for (let ci = 0; ci < sp.cols; ci++) {
          const col = sp.data[ci]
          for (let bi = 0; bi < sp.bands; bi++) {
            const val = col[bi] / 99
            const row = sp.bands - 1 - bi
            const p = (row * sp.cols + ci) * 4
            let r, g, b
            if (val < 0.33) { const k = val / 0.33; r = 20 + 70 * k; g = 10 + 30 * k; b = 40 + 120 * k }
            else if (val < 0.66) { const k = (val - 0.33) / 0.33; r = 90 + 130 * k; g = 40 + 90 * k; b = 160 - 80 * k }
            else { const k = (val - 0.66) / 0.34; r = 220 + 35 * k; g = 130 + 110 * k; b = 80 + 120 * k }
            im.data[p] = r; im.data[p + 1] = g; im.data[p + 2] = b; im.data[p + 3] = 255
          }
        }
        octx.putImageData(im, 0, 0)
        specCacheRef.current = { ref: sp, canvas: oc }
      }
      ctx.imageSmoothingEnabled = true
      ctx.drawImage(specCacheRef.current.canvas, 0, top, w, inner)
    } else {
      // waveform: max of the peak buckets covered by each pixel
      const n = pk.peaks.length
      const mid = top + inner / 2
      const bhMax = inner / 2 * 0.92
      ctx.fillStyle = '#4a7ec7'
      for (let x = 0; x < w; x++) {
        const t0 = v.s + (x / w) * span, t1 = v.s + ((x + 1) / w) * span
        const i0 = Math.floor((t0 / dur) * n), i1 = Math.max(i0 + 1, Math.floor((t1 / dur) * n))
        let m = 0
        for (let i = Math.max(0, i0); i < i1 && i < n; i++) { if (pk.peaks[i] > m) m = pk.peaks[i] }
        const bh = Math.max(1, m * bhMax)
        ctx.fillRect(x, mid - bh, 1, bh * 2)
      }
    }

    // two-lane cue blocks: main (top lane) + secondary (lower lane); active track brighter
    const trs = mk.project?.tracks || []
    const laneTracks = [trs.find((x: any) => x.role === 'main'), trs.find((x: any) => x.role === 'secondary')].filter(Boolean)
    const selIds: string[] = mk.selected || []
    laneTracks.forEach((tt: any, li: number) => {
      const y = h - 14 - li * 10
      const isActive = tt.id === mk.activeTrack
      for (const s of tt.segments || []) {
        if (s.end < v.s || s.start > v.e) continue
        const x0 = xOf(s.start), x1 = xOf(s.end)
        const isSel = isActive && selIds.includes(s.id)
        ctx.fillStyle = isSel ? 'rgba(242,184,75,0.55)' : isActive ? 'rgba(242,184,75,0.24)' : 'rgba(130,180,140,0.4)'
        ctx.fillRect(Math.max(0, x0), y, Math.max(1, Math.min(w, x1) - Math.max(0, x0)), 7)
        if (isActive) {
          ctx.fillStyle = isSel ? '#ffd166' : 'rgba(242,184,75,0.5)'
          if (x0 >= 0 && x0 <= w) ctx.fillRect(Math.round(x0), top, 1, h - top)
          if (x1 >= 0 && x1 <= w) ctx.fillRect(Math.round(x1), top, 1, h - top)
        }
      }
    })

    // playhead
    const px = xOf(curRef.current)
    if (px >= -2 && px <= w + 2) { ctx.fillStyle = '#ff5c5c'; ctx.fillRect(Math.round(px) - 1, 0, 2, h) }
  }, [])

  useEffect(() => {
    draw()
    const onResize = () => draw()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [model, draw])

  useEffect(() => { draw() }, [peaks, project, activeTrack, currentMs, view, selected, specData, specMode, draw])

  const focusCue = useCallback((seg: { start: number; end: number }) => {
    const dur = projectRef.current?.media?.duration || 0
    if (!dur) return
    setView(cueView(seg, dur))
  }, [])

  const stepSelected = useCallback((dir: number) => {
    const pr = projectRef.current
    const sel = selectedRef.current
    if (!pr || !sel.length) return
    const last = sel[sel.length - 1]
    const trs = pr.tracks || []
    const own = trs.find((t: any) => (t.segments || []).some((x: any) => x.id === last))
    const list = (own ? own.segments : ((trs.find((t: any) => t.id === activeTrackRef.current) || trs[0] || {}).segments)) || []
    const i = list.findIndex((s: any) => s.id === last)
    if (i < 0) return
    const nx = list[i + dir]
    if (!nx) return
    setSelected([nx.id]); seek(nx.start); focusCue(nx)
  }, [seek, focusCue])

  const setTrackLang = useCallback((l: string) => {
    mutate((p) => {
      const t = p.tracks.find((x: any) => x.id === activeTrackRef.current) || p.tracks[0]
      if (t) t.language = l
    })
  }, [mutate])

  const zoomBy = useCallback((factor: number) => {
    const dur = projectRef.current?.media?.duration || 0
    if (!dur) return
    const v = viewRef.current || { s: 0, e: dur }
    const nv = zoomView(v, 0.5, factor, dur)
    setView(nv.e - nv.s >= dur - 1 ? null : nv)
  }, [])

  // mouse wheel = zoom around the cursor (Aegisub style)
  useEffect(() => {
    const c = canvasRef.current
    if (!c) return
    const onWheel = (ev: WheelEvent) => {
      const dur = projectRef.current?.media?.duration || 0
      if (!dur) return
      ev.preventDefault()
      const r = c.getBoundingClientRect()
      const frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width))
      const v = viewRef.current || { s: 0, e: dur }
      if (ev.ctrlKey || ev.metaKey) {
        // Ctrl + wheel = zoom around the cursor
        const factor = Math.exp(Math.sign(ev.deltaY) * Math.min(240, Math.abs(ev.deltaY)) * 0.0022)
        const nv = zoomView(v, frac, factor, dur)
        setView(nv.e - nv.s >= dur - 1 ? null : nv)
        return
      }
      // normal wheel = horizontal pan (down / right → forward in time)
      const d = Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) ? ev.deltaY : ev.deltaX
      if (!d) return
      const span = v.e - v.s
      const ns = Math.max(0, Math.min(dur - span, v.s + Math.sign(d) * span * 0.15))
      setView({ s: ns, e: ns + span })
    }
    c.addEventListener('wheel', onWheel, { passive: false })
    return () => c.removeEventListener('wheel', onWheel)
  }, [])

  // spectrogram data for the visible view (fetched on demand, debounced)
  useEffect(() => {
    if (!specMode || !media?.path) return
    const dur = project?.media?.duration || media.duration || 0
    const v = view || { s: 0, e: dur }
    if (v.e <= v.s) return
    let cancelled = false
    const cols = Math.max(240, Math.min(900, Math.round(canvasRef.current?.clientWidth || 1200)))
    const tm = setTimeout(async () => {
      try {
        const d = await core('spectro', media.path, '--track', String(media.audioTrack || 0), '--start', String(Math.round(v.s)), '--end', String(Math.round(v.e)), '--cols', String(cols))
        if (!cancelled) setSpecData({ ...d, s: v.s, e: v.e })
      } catch (e) { /* ignore */ }
    }, 200)
    return () => { cancelled = true; clearTimeout(tm) }
  }, [specMode, view, media, project?.media?.duration])

  useEffect(() => {
    let raf = 0
    const loop = () => {
      // selection-end auto-stop: checked regardless of playingRef (state may lag a frame)
      const v0 = videoRef.current
      if (v0 && stopAtRef.current != null && !v0.paused) {
        const m0 = Math.round(v0.currentTime * 1000)
        const stop0 = stopAtRef.current
        if (m0 >= stop0 - 5) {
          try { v0.pause(); v0.currentTime = stop0 / 1000 } catch (e) { /* ignore */ }
          stopAtRef.current = null
          curRef.current = stop0
          setCurrentMs(stop0)
          setPlaying(false)
        }
      }
      if (playingRef.current) {
        const v = videoRef.current
        if (v) {
          const ms = Math.round(v.currentTime * 1000)
          if (Math.abs(ms - curRef.current) > 20) { curRef.current = ms; setCurrentMs(ms) }
          const vv = viewRef.current
          const dur = projectRef.current?.media?.duration || 0
          if (vv && dur && vv.e - vv.s < dur - 1 && (ms > vv.e - 150 || ms < vv.s)) {
            const sp = vv.e - vv.s
            setView(normView(ms - sp * 0.08, ms + sp * 0.92, dur))
          }
        }
        draw()
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [draw])

  const snapCandidate = useCallback((ms: number, excludeSegId: string): number => {
    const pr = projectRef.current
    if (!pr) return ms
    const dur = pr.media?.duration || 0
    const v = viewRef.current || { s: 0, e: dur }
    const span = Math.max(1, v.e - v.s)
    const w = canvasRef.current?.clientWidth || 1
    const tol = (span / w) * 8
    const tr = pr.tracks.find((t) => t.id === activeTrackRef.current) || pr.tracks[0]
    const cands: number[] = [curRef.current]
    for (const s of tr?.segments || []) if (s.id !== excludeSegId) { cands.push(s.start); cands.push(s.end) }
    const snapped = snapTime(ms, cands, tol)
    if (snapped === ms) return Math.round(ms / 10) * 10
    return snapped
  }, [])

  const dragEdgeTo = useCallback((segId: string, edge: 'start' | 'end', ms: number) => {
    setProject((prev) => {
      if (!prev) return prev
      const next: Project = JSON.parse(JSON.stringify(prev))
      const tr = next.tracks.find((t) => t.id === activeTrackRef.current) || next.tracks[0]
      const s = tr?.segments.find((x) => x.id === segId)
      if (s) {
        const oldStart = s.start, oldEnd = s.end
        if (edge === 'start') s.start = clampEdge(tr.segments, segId, 'start', Math.min(ms, s.end - 20))
        else s.end = clampEdge(tr.segments, segId, 'end', Math.max(ms, s.start + 20))
        syncBoundTimes(next, tr.id, segId, oldStart, oldEnd)
      }
      return next
    })
  }, [])

  const onCanvasDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current
    const pr = projectRef.current
    if (!c || !pr) return
    const dur = pr.media?.duration || peaks?.duration || 0
    if (!dur) return
    const v = viewRef.current || { s: 0, e: dur }
    const span = Math.max(1, v.e - v.s)
    const r = c.getBoundingClientRect()
    const x = e.clientX - r.left
    const ms = Math.round(Math.max(0, Math.min(dur, v.s + (x / r.width) * span)))
    const tr = pr.tracks.find((t) => t.id === activeTrackRef.current) || pr.tracks[0]
    let best: { segId: string; edge: 'start' | 'end'; d: number } | null = null
    for (const s of tr?.segments || []) {
      for (const edge of ['start', 'end'] as const) {
        const px = (((edge === 'start' ? s.start : s.end) - v.s) / span) * r.width
        const d = Math.abs(px - x)
        if (d <= 6 && (!best || d < best.d)) best = { segId: s.id, edge, d }
      }
    }
    if (best) { dragRef.current = { segId: best.segId, edge: best.edge }; e.preventDefault(); return }

    // Aegisub way: with one cue selected, left button sets its start, right button sets its end
    const sel = selectedRef.current
    const single = sel.length === 1 ? tr?.segments.find((s) => s.id === sel[0]) : null
    if (single && (e.button === 0 || e.button === 2)) {
      const edge: 'start' | 'end' = e.button === 2 ? 'end' : 'start'
      const msn = snapCandidate(ms, single.id)
      dragRef.current = { segId: single.id, edge }
      dragEdgeTo(single.id, edge, msn)
      seek(msn)
      e.preventDefault()
      return
    }
    seek(ms)
  }

  useEffect(() => {
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return
      const c = canvasRef.current
      const pr = projectRef.current
      if (!c || !pr) return
      const dur = pr.media?.duration || 0
      if (!dur) return
      const r = c.getBoundingClientRect()
      const v = viewRef.current || { s: 0, e: dur }
      const span = Math.max(1, v.e - v.s)
      let ms = Math.round(v.s + Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * span)
      ms = snapCandidate(ms, dragRef.current.segId)
      const { segId, edge } = dragRef.current
      dragEdgeTo(segId, edge, ms)
    }
    const onUp = () => {
      if (!dragRef.current) return
      dragRef.current = null
      if (projectRef.current) pushHistory(projectRef.current)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [pushHistory, dragEdgeTo, snapCandidate])

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      // Aegisub-like: when cues are selected, play only that range and stop at its end
      let stop: number | null = null
      const sel = selectedRef.current
      const pr = projectRef.current
      const tr = pr?.tracks.find((t) => t.id === activeTrackRef.current) || pr?.tracks[0]
      if (sel.length) {
        let picked = tr ? tr.segments.filter((s) => sel.includes(s.id)) : []
        if (!picked.length) {
          // selection may come from another track (e.g. 双语双列 shows main-track rows while active track is 副轨)
          for (const tt of pr?.tracks || []) picked = picked.concat(tt.segments.filter((s) => sel.includes(s.id)))
        }
        if (picked.length) {
          const a = Math.min(...picked.map((s) => s.start))
          const b = Math.max(...picked.map((s) => s.end))
          stop = b
          // outside the selected range -> jump to its start first
          if (curRef.current < a - 5 || curRef.current >= b - 5) {
            curRef.current = a
            try { v.currentTime = a / 1000 } catch (e) { /* ignore */ }
            setCurrentMs(a)
          }
        }
      }
      stopAtRef.current = stop
      v.play().then(() => setPlaying(true)).catch(() => {})
    } else { v.pause(); setPlaying(false); stopAtRef.current = null }
  }, [])

  const playCue = useCallback((seg: Seg) => {
    const v = videoRef.current
    if (!v) return
    setSelected([seg.id])
    selectedRef.current = [seg.id]
    stopAtRef.current = seg.end
    curRef.current = seg.start
    try { v.currentTime = seg.start / 1000 } catch (e) { /* ignore */ }
    setCurrentMs(seg.start)
    v.play().then(() => setPlaying(true)).catch(() => {})
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'h') { e.preventDefault(); setShowReplace(true); return }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveProject({ as: e.shiftKey }); return }
      // Ctrl+Z / Ctrl+Y 也作用于输入框内（否则浏览器只撤销输入框里刚敲的字，项目级撤销不生效）
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return }
      const el = e.target as HTMLElement
      const tag = el?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        // 正在文本输入：空格就是空格（不再被拦截成播放）；Esc = 退出输入框（之后空格才会播放）
        if (e.key === 'Escape' && tag !== 'SELECT') (el as HTMLElement).blur()
        return
      }
      if (e.code === 'Space') { e.preventDefault(); togglePlay() }
      else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); splitAtPlayhead() }
      else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'c') { e.preventDefault(); mergeSelected() }
      else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); togglePending() }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected() }
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(0.5) }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomBy(2) }
      else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault()
        const sel = selectedRef.current
        if (sel.length !== 1) return
        const pr = projectRef.current
        const tr = pr?.tracks.find((t) => t.id === activeTrackRef.current) || pr?.tracks?.[0]
        const s = tr?.segments.find((x: any) => x.id === sel[0])
        if (!s) return
        const d = e.key === 'ArrowRight' ? 10 : -10
        if (e.shiftKey) updateSegRef.current(s.id, { end: Math.max(s.start + 20, s.end + d) })
        else updateSegRef.current(s.id, { start: Math.max(0, Math.min(s.end - 20, s.start + d)) })
      }
      else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault()
        const pr = projectRef.current
        const tr = pr?.tracks.find((t) => t.id === activeTrackRef.current) || pr?.tracks?.[0]
        const list = tr?.segments || []
        if (!list.length) return
        const sel = selectedRef.current
        const base = sel.length ? list.findIndex((s: any) => s.id === sel[sel.length - 1]) : -1
        let idx = base >= 0 ? base + (e.key === 'ArrowDown' ? 1 : -1) : -1
        if (base < 0) {
          idx = list.findIndex((s: any) => s.start >= curRef.current)
          if (idx < 0) idx = list.length - 1
          if (e.key === 'ArrowUp') idx = Math.max(0, idx - 1)
        }
        if (idx >= 0 && idx < list.length) {
          const sg = list[idx]
          setSelected([sg.id]); seek(sg.start); focusCue(sg)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [togglePlay, undo, redo, splitAtPlayhead, mergeSelected, deleteSelected, zoomBy, focusCue, togglePending, saveProject])

  const clickRow = (id: string, e: React.MouseEvent, list?: Seg[]) => {
    const arr: Seg[] = list || segs
    if (e.shiftKey && selAnchor.current) {
      const a = arr.findIndex((s) => s.id === selAnchor.current), b = arr.findIndex((s) => s.id === id)
      if (a >= 0 && b >= 0) { const [lo, hi] = a < b ? [a, b] : [b, a]; setSelected(arr.slice(lo, hi + 1).map((s) => s.id)); return }
    }
    if (e.ctrlKey || e.metaKey) {
      selAnchor.current = id
      setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))
    } else { selAnchor.current = id; setSelected([id]); const sg = arr.find((s) => s.id === id); if (sg) focusCue(sg) }
  }

  // 行点击 / 拖动多选：单击只选行（不进入输入框），按住鼠标滑过多行 → 选一段
  const rowDown = (id: string, e: React.MouseEvent, list: 'main' | 'active') => {
    if (e.button !== 0) return
    // 已经在编辑这个输入框（双击进入）→ 让输入框走原生行为：放光标 / 拖动选中文本，不当成选行
    const tgt = e.target as HTMLElement | null
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA') && document.activeElement === tgt) return
    e.preventDefault()
    const ae = document.activeElement as HTMLElement | null
    if (ae && ae.tagName === 'INPUT') ae.blur()
    clickRow(id, e, list === 'main' ? (mainTrack?.segments || []) : segs)
    dragSelRef.current = { anchor: selAnchor.current || id, list, moved: false }
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey) {
      const sg = (list === 'main' ? mainTrack?.segments : segs)?.find((s: any) => s.id === id)
      if (sg) seek(sg.start)
    }
  }

  useEffect(() => {
    const onMove = (ev: MouseEvent) => {
      const d = dragSelRef.current
      if (!d) return
      const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null
      const tr = (el && el.closest ? el.closest('tr[data-id]') : null) as HTMLElement | null
      if (!tr) return
      const id = tr.getAttribute('data-id') || ''
      const pr = projectRef.current
      if (!pr) return
      const arr = d.list === 'main'
        ? ((pr.tracks.find((t: any) => t.role === 'main') || pr.tracks[0] || {}).segments || [])
        : ((pr.tracks.find((t: any) => t.id === activeTrackRef.current) || pr.tracks[0] || {}).segments || [])
      const a = arr.findIndex((s: any) => s.id === d.anchor), b = arr.findIndex((s: any) => s.id === id)
      if (a < 0 || b < 0) return
      const [lo, hi] = a < b ? [a, b] : [b, a]
      const ids = arr.slice(lo, hi + 1).map((s: any) => s.id)
      d.moved = true
      const cur = selectedRef.current || []
      if (cur.length === ids.length && cur.every((x: string, i: number) => x === ids[i])) return
      setSelected(ids)
    }
    const onUp = () => { dragSelRef.current = null }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [])

  const updateSeg = (id: string, patch: Partial<Seg>, snap = true, trackId?: string) => {
    mutate((p) => {
      const tid = trackId || activeTrack
      const t = p.tracks.find((x) => x.id === tid) || p.tracks[0]
      const s = t?.segments.find((x) => x.id === id)
      if (!s) return
      if (patch.text !== undefined && patch.text !== s.text) {
        // 手改了文字 → 原 ASS 行内 override（颜色等）不再可靠，丢掉 raw（预览/回写用新文字）
        if ((s as any).raw !== undefined) delete (s as any).raw
        if (!p.overrides) p.overrides = []
        const ovs = p.overrides
        const i = ovs.findIndex((o: any) => o.track === t.id && o.start === s.start)
        if (i >= 0) {
          ovs[i].new = patch.text
          if (ovs[i].old === patch.text) ovs.splice(i, 1)
        } else {
          ovs.push({ track: t.id, start: s.start, old: s.text, new: patch.text })
        }
      }
      if (patch.start !== undefined) patch = { ...patch, start: clampEdge(t.segments, id, 'start', patch.start) }
      if (patch.end !== undefined) patch = { ...patch, end: clampEdge(t.segments, id, 'end', patch.end) }
      const oldStart = s.start, oldEnd = s.end
      Object.assign(s, patch)
      if (patch.start !== undefined || patch.end !== undefined) syncBoundTimes(p, t.id, s.id, oldStart, oldEnd)
    }, snap)
  }
  useEffect(() => { updateSegRef.current = updateSeg })

  const addSeg = () => {
    if (!project) return
    const t = activeTrack
    mutate((p) => {
      const tr = p.tracks.find((x) => x.id === t) || p.tracks[0]
      const last = tr.segments[tr.segments.length - 1]
      const start = last ? last.end : Math.round(curRef.current)
      const id = `${t === 'main' ? 'm' : 'e'}-${PAD(tr.segments.length + 1, 4)}`
      tr.segments.push({ id, start, end: start + 2000, text: '' })
    })
    setSelected([])
  }

  const replaceAll = useCallback(() => {
    const pr = projectRef.current
    if (!pr || !findTxt) return
    let rx: RegExp
    try {
      rx = reRegex ? new RegExp(findTxt, 'g') : new RegExp(findTxt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
    } catch (e: any) { setReplaceMsg('正则错误: ' + String(e)); return }
    const trk = pr.tracks.find((t) => t.id === activeTrack) || pr.tracks[0]
    if (!trk) return
    const upd: Record<string, string> = {}
    for (const s of trk.segments) {
      const nt = (s.text || '').replace(rx, replTxt)
      if (nt !== s.text) upd[s.id] = nt
    }
    const n = Object.keys(upd).length
    if (n) mutate((p) => {
      const t2 = p.tracks.find((t) => t.id === trk.id) || p.tracks[0]
      for (const s of t2.segments) if (upd[s.id] !== undefined) s.text = upd[s.id]
    })
    setReplaceMsg(`替换了 ${n} 条`)
    setBusy(`替换完成：${n} 条被修改`)
  }, [findTxt, replTxt, reRegex, activeTrack, mutate])

  const checkUpdateNow = useCallback(async () => {
    setBusy('检查更新…')
    try {
      const r = await window.bsub.checkUpdate()
      if (!r?.ok) { setBusy('检查更新失败：' + (r?.error || '未知错误')); return }
      if (r.hasUpdate) { setUpd(r); setUpdPhase('idle'); setUpdMsg(''); setBusy('发现新版本 v' + r.latest) }
      else setBusy('已是最新版本 v' + r.current)
    } catch (e: any) { setBusy('检查更新失败：' + String(e)) }
  }, [])

  const doUpdateDownload = useCallback(async () => {
    setUpdPhase('downloading'); setUpdMsg('')
    try {
      const r = await window.bsub.downloadUpdate()
      if (!r?.ok) throw new Error(r?.error || 'download failed')
      setUpdPhase('ready')
      setUpdMsg('v' + (r.version || upd?.latest) + ' 已下载并准备好，重启后生效')
    } catch (e: any) { setUpdPhase('error'); setUpdMsg('下载失败：' + String(e)) }
  }, [upd])

  const currentTrack = track
  const hasTracks = (project?.tracks?.length || 0) > 1

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">Bi<span>Sub</span> 双语字幕工作台</div>
        <button onClick={checkUpdateNow} title="检查更新（在线更新：显示更新内容 → 下载 → 重启替换文件）" style={{ padding: '2px 6px', fontSize: 11, color: 'var(--dim)' }}>v{appVer || '…'}{appBuild ? ' · b' + appBuild : ''}</button>
        <button onClick={openMedia}>打开媒体</button>
        <button onClick={importSubtitle} disabled={!project}>导入字幕</button>
        <button onClick={importSecondary} disabled={!project} title="把外语（OCR 源/外字幕）导入副轨，然后可对齐">导入副字幕</button>
        <button onClick={runAlign} disabled={!project || isAligned || !(project.tracks?.some((t) => t.role === 'secondary' && t.segments?.length))}
          title={isAligned ? '已对齐：副轨时间与主轨一致（重新导入副字幕后会自动变回可点）' : '把副轨按主轨时间轴对齐、切分（GANGSTA 规则）'}
          style={isAligned ? { opacity: 0.5 } : undefined}>{isAligned ? '已对齐' : '双语对齐'}</button>
        <button onClick={openProject}>打开工程</button>
        {autoSaved && <button onClick={restoreAutosave} title="恢复上一次自动保存的工程（每 1 秒静默存一次）">恢复自动保存</button>}
        <button onClick={() => saveProject()} disabled={!project} title="保存工程（Ctrl+S）；Ctrl+Shift+S 另存为">保存工程</button>
        <button onClick={() => { void saveSubtitle() }} disabled={!track || !segs.length} title="保存字幕到当前轨的源字幕文件（按扩展名，原文件先备份成 .bak）；无源文件 → 弹「字幕另存为…」。要保留原 ASS 的样式请用「回写原ASS(样式)」">保存字幕</button>
        <button onClick={() => { void saveSubtitleAs() }} disabled={!track || !segs.length} title="字幕另存为…：按扩展名选择 ASS / SRT">字幕另存为…</button>
        <button onClick={() => setShowStyle(true)} disabled={!project || !selected.length} title={selected.length ? '副轨输出样式：保存 ASS 时副轨行追加到这个自定义样式（名称/字体/字号/颜色/描边…）；可「复制主轨」' : '先选择要更改的行，才能改副轨样式'}>副轨样式…</button>
        <button onClick={() => runPatch(false)} disabled={!project || !track?.source} title="把当前轨的文本按行回写到导入时的 ASS（保留原样式；先预览，确认后自动备份）">回写原ASS(样式)</button>
        <span className="spacer" />
        <select value={lang} onChange={(e) => setLang(e.target.value)} title="识别语言">
          {['ja', 'zh', 'en', 'ko'].map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
        <select value={model} onChange={(e) => setModel(e.target.value)} title="ASR 模型 — ★推荐 = 当前语言下本机实测可用、适配最好的首选；标（实验）的模型本机实测有异常；未接入的已隐藏">
          {modelOptions.map((m: any) => (
            <option key={m.model} value={m.model}>{m.model}{recModels.includes(m.model) ? '  ★推荐' : ''}{m.status === 'experimental' ? '  （实验）' : ''}</option>
          ))}
        </select>
        <select value={recipe} onChange={(e) => setRecipe(e.target.value)} title="音频预处理（识别用音轨；改动后会自动重新解码并缓存）">
          <option value="raw">原始音轨</option>
          <option value="loudnorm">响度归一</option>
          <option value="denoise">降噪</option>
          <option value="loudnorm+denoise">响度+降噪</option>
          <option value="center">中置声道 (5.1)</option>
          <option value="vocals">人声分离 Demucs（重听窗口）</option>
        </select>
        <button className="primary" onClick={runASR} disabled={!media || !!busy} title="对整段媒体跑 ASR，覆盖主轨">ASR 转写整集</button>
        <button className="primary" onClick={() => relistenSel('per-cue')} disabled={!project || !selected.length || !!busy}>重听所选</button>
        <button onClick={() => relistenSel('range')} disabled={!project || !selected.length || !!busy} title="连续选区合成一段音频识别，按词级时间重新分配">整段重听</button>
      </div>

      {(busy || err) && (
        <div className="topbar" style={{ borderBottom: '1px solid var(--line)' }}>
          {busy && <span className="status" style={{ maxWidth: '100%' }}>⏳ {busy}</span>}
          {err && <span className="status" style={{ color: '#e07a7a', maxWidth: '100%' }} title={err}>⚠ {err}</span>}
        </div>
      )}

      <div className="main">
        <div className="left">
          <div className="player">
            {media ? (
              <>
                <video ref={videoRef} src={mediaUrl || undefined} controls={false} onLoadedMetadata={() => { const ms = pendingSeekRef.current; if (ms != null) applySeek(ms) }} onTimeUpdate={(e) => { const el = e.target as HTMLVideoElement; const ms = Math.round(el.currentTime * 1000); curRef.current = ms; if (!playingRef.current) setCurrentMs(ms); const st = stopAtRef.current; if (st != null && ms >= st - 5) { try { el.pause(); el.currentTime = st / 1000 } catch (err) { /* ignore */ } stopAtRef.current = null; curRef.current = st; setCurrentMs(st); setPlaying(false) } }} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} style={{ width: '100%', maxHeight: '100%' }} />
                {needsProxy && (
                  <div className="placeholder" style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center', justifyContent: 'center', background: 'rgba(8,10,13,0.9)' }}>
                    <div>该格式（{media.path.split('.').pop()}）浏览器内核无法直接播放</div>
                    <button className="primary" onClick={makeProxy} disabled={!!busy}>生成播放代理（FFmpeg 流拷贝，约 20–60 秒）</button>
                  </div>
                )}
                {media && !jassReady && (activeMainSeg?.text || activePreviewExt?.text) && (
                  <AssPreview main={activeMainSeg} ext={activePreviewExt} styleDefs={(project as any)?.styleDefs} outStyle={(project as any)?.outStyle}
                    w={vidBox.w} h={vidBox.h} playResX={(project as any)?.playResX || 1920} playResY={(project as any)?.playResY || 1080} />
                )}
              </>
            ) : (
              <div className="placeholder">
                <div>还没有打开媒体</div>
                <div>点左上角「打开媒体」选择视频或音轨</div>
                <div style={{ fontSize: 12 }}>（m2ts / mkv 会先做播放代理）</div>
              </div>
            )}
          </div>
          <div className="mediabar">
            <button onClick={togglePlay} disabled={!media}>{playing ? '⏸ 暂停' : '▶ 播放'}</button>
            <span className="clock">{fmt(currentMs)}</span>
            <button onClick={() => seek(Math.max(0, currentMs - 3000))}>-3s</button>
            <button onClick={() => seek(Math.min(media?.duration || 0, currentMs + 3000))}>+3s</button>
            <span style={{ color: 'var(--dim)', fontSize: 11 }}>{media ? media.path.split('\\').pop() : ''}</span>
          </div>
        </div>

        <div className="right">
      <div className="wavewrap">
        <div className="wavehint">
          <span>波形 · 滚轮 左右移动 / Ctrl+滚轮 缩放 · 左键设所选句开头 / 右键设结尾 · 拖边缘微调</span>
          <span>视窗 {view ? `${fmtShort(view.s)}–${fmtShort(view.e)}` : '全览'} · 时长 {fmt(project?.media?.duration || 0)}</span>
          <button onClick={() => zoomBy(0.5)} title="放大">放大 +</button>
          <button onClick={() => zoomBy(2)} title="缩小">缩小 −</button>
          <button onClick={() => setView(null)} title="显示整段音频">全览</button>
          <button onClick={() => { const sg = segs.find((s) => selected.includes(s.id)) || activeSeg; if (sg) { focusCue(sg); seek(sg.start) } }} title="把视窗缩到所选句">定位所选</button>
          <button onClick={() => setSpecMode((v) => !v)} title="切换 波形 / 频谱（辅音、气声看频谱更清楚）">{specMode ? '波形视图' : '频谱视图'}</button>
          <span>空格 播放所选（到所选结尾自动停）· B 拆分 · C 合并 · Del 删除 · Ctrl+Z/Y 撤销 · 按住鼠标拖动 / Shift / Ctrl 多选 · 双击行内文本可编辑</span>
          <span>↑↓ 换句 · Alt+←→ 微调 start 10ms（+Shift 改 end）· Ctrl+S 保存 · Ctrl+Shift+S 另存</span>
        </div>
        <canvas ref={canvasRef} className="wave" onMouseDown={onCanvasDown} onContextMenu={(e) => e.preventDefault()} />
      </div>
          {(() => {
            const si = selected.length === 1 ? segs.findIndex((s) => s.id === selected[0]) : -1
            const sg = si >= 0 ? segs[si] : null
            if (!sg) return (
              <div className="editbox" style={{ color: 'var(--dim)' }}>
                {selected.length > 1 ? `已选 ${selected.length} 条` : '未选行'} — 在下方字幕列表点选一行 → 在这里编辑文本 / 时间（Enter 下一句 · Shift+Enter 上一句）
              </div>
            )
            const bd = (project?.bindings || []).find((x: any) => x.main === sg.id || x.ext === sg.id)
            let pair: any = null
            if (bd) {
              const oid = bd.main === sg.id ? bd.ext : bd.main
              for (const tt of project?.tracks || []) {
                const ss = (tt.segments || []).find((x: any) => x.id === oid)
                if (ss) { pair = { tr: tt, seg: ss }; break }
              }
            }
            if (!pair) {
              const otherRole = track?.role === 'main' ? 'secondary' : track?.role === 'secondary' ? 'main' : null
              const ot = otherRole ? project?.tracks.find((t: any) => t.role === otherRole) : null
              const os = (ot?.segments || []).find((x: any) => x.start === sg.start)
              if (ot && os) pair = { tr: ot, seg: os }
            }
            const secTr = project?.tracks.find((t: any) => t.role === 'secondary')
            const canAddSecond = !pair && !!secTr && track?.role === 'main'
            return (
              <SelEditor key={sg.id} seg={sg} idx={si} trackLabel={`${track?.name || track?.role || ''}（${track?.language || ''}）`}
                onChangeText={(v: string) => updateSeg(sg.id, { text: v })}
                onChangeStart={(v: string) => { const ms = parseTime(v); if (ms !== null) updateSeg(sg.id, { start: Math.min(ms, sg.end - 1) }) }}
                onChangeEnd={(v: string) => { const ms = parseTime(v); if (ms !== null) updateSeg(sg.id, { end: Math.max(ms, sg.start + 1) }) }}
                onStep={stepSelected}
                secondSeg={pair?.seg || null}
                secondShow={!!pair || canAddSecond}
                secondLabel={pair ? `${pair.tr.name || pair.tr.role || ''}（${pair.tr.language || ''}）` : (secTr ? `${secTr.name || '副轨'}（${secTr.language || ''}）` : '')}
                onSecondText={(v: string) => {
                  if (pair) updateSeg(pair.seg.id, { text: v }, true, pair.tr.id)
                  else if (canAddSecond) addSecondaryFor(sg, v)
                }} />
            )
          })()}
        </div>
      </div>

      <div className="bottomarea">
          <div className="trackbar">
            {hasTracks ? (
              <select value={activeTrack} onChange={(e) => { setActiveTrack(e.target.value); setSelected([]) }}>
                {project?.tracks.map((t) => <option key={t.id} value={t.id}>{t.name || t.role}（{t.language}，{t.segments.length} 条）</option>)}
              </select>
            ) : <span style={{ color: 'var(--dim)' }}>主轨</span>}
            {hasTracks && (
              <select value={track?.language || 'zh'} onChange={(e) => setTrackLang(e.target.value)} title="当前轨语言（用于导出样式名 / ASR 目标轨判断）；导入时已按字幕文本自动判定">
                {['zh', 'ja', 'en', 'ko'].map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
            )}
            <span className="count">{segs.length} 条 · 已选 {selected.length}</span>
            <span className="spacer" />
            <button onClick={addSeg} disabled={!project}>＋ 新增一行</button>
            <button onClick={splitAtPlayhead} disabled={!project} title="在播放头处拆开本条（B）">拆分（B）</button>
            <button onClick={mergeSelected} disabled={selected.length < 2} title="合并选中的相邻字幕（C）">合并（C）</button>
            <button onClick={deleteSelected} disabled={!selected.length}>删除所选</button>
            <button onClick={undo} disabled={hip <= 0}>撤销</button>
            <button onClick={redo} disabled={hip >= history.length - 1}>重做</button>
            <button onClick={() => setBilingualView((v) => !v)} disabled={!extTrack} title="主轨/副轨并排编辑">{bilingualView ? '单轨视图' : '双语双列'}</button>
            <button onClick={() => runQa(false)} disabled={!project} title="结构检查：空文本 / 重叠 / 重复文字 / 时长<=0">检查</button>
            <button onClick={() => runQa(true)} disabled={!project || !selected.length} title="对选中的行做 ASR 校对（未识别 / 与识别不符）">校对(识别)</button>
            <button onClick={runCompare} disabled={!project || !selected.length || !!busy} title="对所选行用两种预处理各识别一遍，并排比较">A/B对比</button>
            <button onClick={runSnapVoice} disabled={!project || !!busy} title="用 VAD 语音边界贴合所选句的起止（不选=整轨）">贴语音</button>
            <button onClick={runResplit} disabled={!project || selected.length < 2 || !!busy} title="重排所选分句：把所选主轨句的副轨文本合回一段，按主轨句子的字数比例重新自动分句（Shift 多选多条后可用）">重排所选</button>
            <button onClick={runSyncOffset} disabled={!project || !!busy} title="整体对轴：找最佳整体偏移（VAD 重叠打分 ±3s，50ms 步进），预览后应用">整体对轴</button>
            <button onClick={togglePending} disabled={!selected.length} title="把所选句标为待定 / 取消（F）">待定</button>
            <button onClick={() => { setShowReplace(true); setReplaceMsg('') }} title="查找替换当前轨（Ctrl+H）">替换</button>
          </div>

          <div className="list">
            {!project ? (
              <div className="empty">打开媒体后，可导入字幕（SRT / ASS）或用「ASR 转写整集」生成字幕。</div>
            ) : segs.length === 0 ? (
              <div className="empty">还没有字幕。导入 SRT/ASS，或点「ASR 转写整集」。</div>
            ) : bilingualView && mainTrack && extTrack ? (
              <table className="cues">
                <thead>
                  <tr>
                    <th style={{ width: 46 }}>#</th>
                    <th style={{ width: 104 }}>开始</th>
                    <th style={{ width: 104 }}>结束</th>
                    <th>主轨 · {mainTrack.name || '主轨'}（{mainTrack.language}）</th>
                    <th>副轨 · {extTrack.name || '副轨'}（{extTrack.language}）</th>
                    <th style={{ width: 34 }} />
                  </tr>
                </thead>
                <tbody>
                  {mainTrack.segments.map((s, i) => {
                    const e = extByStart.get(s.start)
                    return (
                      <tr key={s.id} data-id={s.id} className={(selected.includes(s.id) ? 'sel ' : '') + (activeMainSeg?.id === s.id ? 'cur' : '')} onMouseDown={(ev) => rowDown(s.id, ev, 'main')}
                        onDoubleClick={(ev) => { const el = (ev.target as HTMLElement).closest('input'); if (el) (el as HTMLInputElement).focus() }}>
                        <td className="idx">{i + 1}</td>
                        <td className="tin" style={{ fontFamily: 'Consolas,monospace' }}>{fmtShort(s.start)}</td>
                        <td className="tin" style={{ fontFamily: 'Consolas,monospace' }}>{fmtShort(s.end)}</td>
                        <td><input className="ttext" key={s.id + '|' + s.text} defaultValue={s.text} onBlur={(ev) => updateSeg(s.id, { text: ev.target.value })} /></td>
                        <td><input className="ttext" key={(e?.id || 'n-' + s.id) + '|' + (e?.text || '')} defaultValue={e?.text || ''} placeholder={e ? '' : '（空）输入文字 → 新建副轨'} onBlur={(ev) => { if (e) updateSeg(e.id, { text: ev.target.value }, true, extTrack.id); else if (ev.target.value.trim()) addSecondaryFor(s, ev.target.value) }} /></td>
                        <td><button style={{ padding: '2px 6px' }} onClick={(ev) => { ev.stopPropagation(); seek(s.start) }} title="跳到本句">▶</button></td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            ) : (
              <table className="cues">
                <thead>
                  <tr>
                    <th style={{ width: 46 }}>#</th>
                    <th style={{ width: 112 }}>开始</th>
                    <th style={{ width: 112 }}>结束</th>
                    <th>文本</th>
                    <th style={{ width: 34 }} />
                  </tr>
                </thead>
                <tbody>
                  {segs.map((s, i) => (
                    <CueRow key={s.id} s={s} i={i} selected={selected.includes(s.id)} isCur={activeSeg?.id === s.id}
                      onRowDown={(e) => rowDown(s.id, e, 'active')}
                      onChangeText={(v) => updateSeg(s.id, { text: v })}
                      onChangeStart={(v) => { const ms = parseTime(v); if (ms !== null) updateSeg(s.id, { start: Math.min(ms, s.end - 1) }) }}
                      onChangeEnd={(v) => { const ms = parseTime(v); if (ms !== null) updateSeg(s.id, { end: Math.max(ms, s.start + 1) }) }}
                      onSeek={() => playCue(s)}
                    />
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {qaRes && (
            <div className="relisten">
              <h3>检查结果{qaRes.scoped ? '（仅所选行）' : ''}（{qaRes.trackId ? ((project?.tracks.find((t) => t.id === qaRes.trackId)?.name) || qaRes.trackId) + ' · ' : ''}结构 {qaRes.structural.length} 条{qaRes.asr ? ` · 识别 ${qaRes.asr.length} 条` : ''}）
                <button style={{ marginLeft: 10 }} onClick={() => setQaRes(null)}>关闭</button>
              </h3>
              {qaRes.structural.length === 0 && <div style={{ color: 'var(--dim)' }}>结构检查没有发现问题。</div>}
              {qaRes.structural.map((f: any) => (
                <div className="rrow" key={f.id} style={{ cursor: 'pointer' }} onClick={() => { setSelected([f.id]); seek(f.start) }}>
                  <span className="tag">{f.id} · {fmt(f.start)}</span>
                  <span className="old">{f.text}</span>
                  <span className="new" style={{ color: '#e0b36a' }}>{f.issues.join(' / ')}</span>
                </div>
              ))}
              {(qaRes.asr || []).map((f: any) => (
                <div className="rrow" key={'asr-' + f.id}>
                  <span className="tag">{f.id} · {fmt(f.start)}</span>
                  <span className="old">{f.text}</span>
                  <span className="new">{f.heard || '（无）'}</span>
                  <span className="conf">{Math.round((f.similarity || 0) * 100)}%</span>
                  <button onClick={() => applyHeard(f)} disabled={!f.heard}>采用</button>
                </div>
              ))}
            </div>
          )}

          {patchInfo && (
            <div className="relisten">
              <h3>回写原 ASS 预览：{patchInfo.changed?.length || 0} 行将修改（样式 {patchInfo.style}）
                <button style={{ marginLeft: 10 }} onClick={() => setPatchInfo(null)}>取消</button>
                <button className="primary" style={{ marginLeft: 6 }} onClick={() => runPatch(true)}>确认写入（自动备份）</button>
              </h3>
              <div style={{ color: 'var(--dim)', fontSize: 11 }}>{track?.source} ｜ 跳过 {patchInfo.skipped?.length || 0} ｜ 文件有而工程无 {patchInfo.missing?.length || 0}</div>
              {(patchInfo.changed || []).slice(0, 40).map((c: any, i: number) => (
                <div className="rrow" key={c.start + '-' + i}>
                  <span className="tag">{fmt(c.start)}</span>
                  <span className="old">{c.old}</span>
                  <span className="new">{c.new}</span>
                </div>
              ))}
              {(patchInfo.skipped || []).slice(0, 20).map((s: any, i: number) => (
                <div className="rrow" key={'sk' + i}>
                  <span className="tag">{fmt(s.start)}</span>
                  <span className="old" style={{ color: '#e0b36a' }}>跳过·原文件已改：{s.file}</span>
                  <span className="new">导入时：{s.orig}</span>
                </div>
              ))}
            </div>
          )}

          {syncRes && (
            <div className="relisten">
              <h3>整体对轴：建议偏移 {syncRes.shift} ms
                <button style={{ marginLeft: 10 }} onClick={() => setSyncRes(null)}>取消</button>
                <button className="primary" style={{ marginLeft: 6 }} onClick={applySyncOffset} disabled={!syncRes.shift}>应用偏移（全部轨道）</button>
              </h3>
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>
                字幕落在语音上的比例：现在 {Math.round(100 * syncRes.score0 / Math.max(1, syncRes.total))}% → 偏移后 {Math.round(100 * syncRes.score / Math.max(1, syncRes.total))}%（总时长 {Math.round(syncRes.total / 1000)}s）
                {!syncRes.shift && ' · 已是最佳对位'}
              </div>
            </div>
          )}

          {abRes && (
            <div className="relisten">
              <h3>A/B 识别对比（{abRes.recipes.join(' vs ')}）
                <button style={{ marginLeft: 10 }} onClick={() => setAbRes(null)}>关闭</button>
              </h3>
              {(abRes.rows || []).map((row: any) => (
                <div className="rrow" key={row.id}>
                  <span className="tag">{row.id}</span>
                  {abRes.recipes.map((rc: string) => <span className="new" key={rc}>{rc}: {row.texts[rc] || '（无）'}</span>)}
                </div>
              ))}
            </div>
          )}

          {relisten && (() => {
            const rtr = project?.tracks.find((t) => t.id === relisten.trackId)
            const rsegs = rtr?.segments || segs
            const rows = relisten.results.map((r) => {
              const seg = rsegs.find((s) => s.id === r.id)
              const old = seg?.text || ''
              const sim = similarity(old, r.newText || '')
              return { r, seg, old, sim }
            })
            const isDiff = (x: { sim: number; r: any }) => x.sim < 0.8 || !x.r.newText
            const shown = onlyDiff ? rows.filter(isDiff) : rows
            const nDiff = rows.filter(isDiff).length
            return (
              <div className="relisten">
                <h3>重听结果{rtr ? ` · ${rtr.name || rtr.id}（${rtr.language}）` : ''}（{rows.length}，差异 {nDiff}）
                  <label style={{ fontSize: 12, marginLeft: 10, color: 'var(--dim)', fontWeight: 400 }}>
                    <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} /> 只看差异(&lt;80%)
                  </label>
                  <label style={{ fontSize: 12, marginLeft: 10, color: 'var(--dim)', fontWeight: 400 }} title="采用时用识别到的词级时间码修正该条起止（联动副轨）">
                    <input type="checkbox" checked={fixTimes} onChange={(e) => setFixTimes(e.target.checked)} /> 按词级时间码修正起止
                  </label>
                </h3>
                {shown.length === 0 && <div style={{ color: 'var(--dim)' }}>所选范围与识别结果基本一致。</div>}
                {shown.map(({ r, seg, old, sim }) => (
                  <div className="rrow" key={r.id}>
                    <span className="tag">{r.id} · {fmt(seg?.start || 0)}</span>
                    <span className="old">{old}</span>
                    <span className="new">{r.newText || '（无）'}</span>
                    <span className="conf" style={{ color: sim < 0.6 ? '#e07a7a' : sim < 0.8 ? '#e0b36a' : '#7fc98a' }}>{Math.round(sim * 100)}%</span>
                    <button onClick={() => applyRelisten(r, false)} disabled={!r.newText}>采用</button>
                  </div>
                ))}
                <div style={{ marginTop: 6, display: 'flex', gap: 8 }}>
                  <button className="primary" onClick={() => applyRelisten(null, true)}>全部采用</button>
                  <button onClick={() => setRelisten(null)}>关闭</button>
                </div>
              </div>
            )
          })()}
      </div>

      {showStyle && (
        <OutStyleDialog initial={(project as any)?.outStyle} copyStyle={selMainStyle} selectedCount={selected.length} onClose={() => setShowStyle(false)}
          onApply={(st: any) => { mutate((p) => { (p as any).outStyle = st }); setShowStyle(false); setBusy('已保存副轨样式：「' + st.name + '」') }} />
      )}

      {showReplace && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 99 }} onClick={() => setShowReplace(false)}>
          <div style={{ background: '#1a2028', border: '1px solid #33415a', borderRadius: 10, padding: 16, width: 480, maxWidth: '90vw' }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 10px' }}>查找替换（当前轨）</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <input autoFocus value={findTxt} onChange={(e) => setFindTxt(e.target.value)} placeholder="查找…" style={{ padding: 6, fontSize: 13 }} />
              <input value={replTxt} onChange={(e) => setReplTxt(e.target.value)} placeholder="替换为…" style={{ padding: 6, fontSize: 13 }} />
              <label style={{ fontSize: 12, color: 'var(--dim)' }}><input type="checkbox" checked={reRegex} onChange={(e) => setReRegex(e.target.checked)} /> 正则（区分大小写）</label>
            </div>
            {replaceMsg && <div style={{ marginTop: 8, color: '#9fd39f' }}>{replaceMsg}</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
              <button className="primary" onClick={replaceAll} disabled={!findTxt}>全部替换</button>
              <button onClick={() => setShowReplace(false)}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {upd && upd.hasUpdate && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ background: '#1a2028', border: '1px solid #33415a', borderRadius: 10, padding: 18, width: 560, maxWidth: '90vw' }}>
            <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>发现新版本 v{upd.latest} <span style={{ color: 'var(--dim)', fontSize: 12 }}>（当前 v{upd.current}）</span></h2>
            <div style={{ whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: 1.6, maxHeight: 260, overflow: 'auto', color: '#d7dde6' }}>{upd.notes || '（无更新说明）'}</div>
            <div style={{ color: 'var(--dim)', fontSize: 11, marginTop: 6 }}>
              {upd.date ? '发布日期：' + upd.date : ''}{upd.size ? ' · 下载 ' + Math.round(upd.size / 1024) + ' KB' : ''}
            </div>
            {updMsg && <div style={{ marginTop: 8, color: updPhase === 'error' ? '#e07a7a' : '#9fd39f' }}>{updMsg}</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              {updPhase === 'ready'
                ? <button className="primary" onClick={() => window.bsub.relaunch()}>立即重启应用更新</button>
                : <button className="primary" onClick={doUpdateDownload} disabled={updPhase === 'downloading'}>{updPhase === 'downloading' ? '下载中…' : '下载并更新'}</button>}
              <button onClick={() => { setUpd(null); setUpdPhase('idle'); setUpdMsg('') }}>稍后</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

const CueRow = React.memo(function CueRow(props: {
  s: Seg; i: number; selected: boolean; isCur: boolean
  onRowDown: (e: React.MouseEvent) => void
  onChangeText: (v: string) => void
  onChangeStart: (v: string) => void
  onChangeEnd: (v: string) => void
  onSeek: () => void
}) {
  const { s, i, selected, isCur } = props
  const [text, setText] = useState(s.text)
  const [st, setSt] = useState(fmtShort(s.start))
  const [en, setEn] = useState(fmtShort(s.end))
  useEffect(() => { setText(s.text) }, [s.text])
  useEffect(() => { setSt(fmtShort(s.start)) }, [s.start])
  useEffect(() => { setEn(fmtShort(s.end)) }, [s.end])
  return (
    <tr data-id={s.id} className={(selected ? 'sel ' : '') + (isCur ? 'cur ' : '') + (s.flag === 'pending' ? 'pending' : '')} onMouseDown={props.onRowDown}
      onDoubleClick={(e) => { const el = (e.target as HTMLElement).closest('input'); if (el) (el as HTMLInputElement).focus() }}>
      <td className="idx">{s.flag === 'pending' ? '⚑' : ''}{i + 1}</td>
      <td><input className="tin" value={st} onChange={(e) => setSt(e.target.value)} onBlur={() => props.onChangeStart(st)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} /></td>
      <td><input className="tin" value={en} onChange={(e) => setEn(e.target.value)} onBlur={() => props.onChangeEnd(en)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} /></td>
      <td>
        <input className="ttext" value={text} onChange={(e) => { setText(e.target.value); props.onChangeText(e.target.value) }} />
      </td>
      <td><button style={{ padding: '2px 6px' }} onClick={(e) => { e.stopPropagation(); props.onSeek() }} title="从本句开始播放">▶</button></td>
    </tr>
  )
})

function OutStyleDialog(props: { initial: any; copyStyle?: any; selectedCount?: number; onClose: () => void; onApply: (s: any) => void }) {
  const [d, setD] = useState<any>({ ...DEFAULT_OUTSTYLE, ...(props.initial || {}) })
  const up = (k: string, v: any) => setD((x: any) => ({ ...x, [k]: v }))
  const inp: any = { flex: 1, width: '100%', padding: 4, background: '#0f1216', border: '1px solid #33415a', borderRadius: 4, color: 'var(--text)', fontSize: 12 }
  const cell = (label: string, el: any) => [<span key={label + 'l'} style={{ color: 'var(--dim)', fontSize: 12 }}>{label}</span>, el]
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 99 }} onClick={props.onClose}>
      <div style={{ background: '#1a2028', border: '1px solid #33415a', borderRadius: 10, padding: 16, width: 540, maxWidth: '92vw' }} onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: '0 0 4px' }}>副轨输出样式</h3>
        <div style={{ color: 'var(--dim)', fontSize: 12, marginBottom: 10 }}>保存 ASS 时：主轨保留原文件的每行样式；副轨行追加到下面这个样式（不存在会新建一个 Style 行）。</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <button disabled={!props.copyStyle} title="把所选行对应的主轨样式（字体/字号/颜色/描边/对齐/边距…）填进下面（样式名保留）"
            onClick={() => { const s = props.copyStyle; if (!s) return; setD((x: any) => ({ ...x, fontname: s.Fontname || x.fontname, fontsize: Number(s.Fontsize) || x.fontsize, primary: s.PrimaryColour || x.primary, outlineColor: s.OutlineColour || x.outlineColor, outline: s.Outline != null ? Number(s.Outline) : x.outline, shadow: s.Shadow != null ? Number(s.Shadow) : x.shadow, bold: String(s.Bold).trim() === '-1' || Number(s.Bold) === -1, alignment: Number(s.Alignment) || x.alignment, marginV: s.MarginV != null ? Number(s.MarginV) : x.marginV })) }}>复制主轨</button>
          <span style={{ color: 'var(--dim)', fontSize: 12 }}>{props.copyStyle ? ('主轨样式：' + (props.copyStyle.Fontname || '') + ' / ' + (props.copyStyle.Fontsize || '') + ' / 描边 ' + (props.copyStyle.Outline ?? '') + ' ' + (props.copyStyle.OutlineColour || '')) : '（所选行没有可用的主轨样式）'}</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '84px 1fr 84px 1fr', gap: 6, alignItems: 'center' }}>
          {cell('样式名', <input key="name" style={inp} value={d.name} onChange={(e) => up('name', e.target.value)} />)}
          {cell('字体', <input key="font" style={inp} value={d.fontname} onChange={(e) => up('fontname', e.target.value)} />)}
          {cell('字号', <input key="size" style={inp} type="number" value={d.fontsize} onChange={(e) => up('fontsize', Number(e.target.value))} />)}
          {cell('对齐 (ASS)', <input key="align" style={inp} type="number" value={d.alignment} onChange={(e) => up('alignment', Number(e.target.value))} />)}
          {cell('主色 (ASS)', <input key="primary" style={inp} value={d.primary} onChange={(e) => up('primary', e.target.value)} />)}
          {cell('描边色', <input key="ocol" style={inp} value={d.outlineColor} onChange={(e) => up('outlineColor', e.target.value)} />)}
          {cell('描边宽', <input key="outl" style={inp} type="number" value={d.outline} onChange={(e) => up('outline', Number(e.target.value))} />)}
          {cell('阴影', <input key="shadow" style={inp} type="number" value={d.shadow} onChange={(e) => up('shadow', Number(e.target.value))} />)}
          {cell('底边距', <input key="mv" style={inp} type="number" value={d.marginV} onChange={(e) => up('marginV', Number(e.target.value))} />)}
          {cell('粗体', <label key="bold" style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}><input type="checkbox" checked={!!d.bold} onChange={(e) => up('bold', e.target.checked)} /> 加粗</label>)}
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
          <button onClick={props.onClose}>取消</button>
          <button className="primary" onClick={() => props.onApply(d)} disabled={!String(d.name || '').trim() || props.selectedCount === 0} title={props.selectedCount === 0 ? '要先选择行才能改副轨样式' : undefined}>保存样式</button>
        </div>
      </div>
    </div>
  )
}

function SelEditor(props: {
  seg: Seg; idx: number; trackLabel: string
  onChangeText: (v: string) => void; onChangeStart: (v: string) => void; onChangeEnd: (v: string) => void
  onStep: (dir: number) => void
  secondSeg?: any | null; secondLabel?: string; onSecondText?: (v: string) => void; secondShow?: boolean
}) {
  const { seg } = props
  const [text, setText] = useState(seg.text)
  const [st, setSt] = useState(fmtShort(seg.start))
  const [en, setEn] = useState(fmtShort(seg.end))
  const [text2, setText2] = useState(props.secondSeg?.text || '')
  useEffect(() => { setText(seg.text) }, [seg.text])
  useEffect(() => { setSt(fmtShort(seg.start)) }, [seg.start])
  useEffect(() => { setEn(fmtShort(seg.end)) }, [seg.end])
  useEffect(() => { setText2(props.secondSeg?.text || '') }, [props.secondSeg?.id, props.secondSeg?.text])
  const enter = (e: React.KeyboardEvent<HTMLInputElement>, commit?: () => void) => {
    if (e.key === 'Enter') { e.preventDefault(); if (commit) commit(); props.onStep(e.shiftKey ? -1 : 1) }
    else if (e.key === 'Escape') (e.target as HTMLInputElement).blur()
  }
  return (
    <div className="editbox">
      <div className="edithead">
        <span className="editno">#{props.idx + 1}</span>
        <input className="tin edit-time" value={st} onChange={(e) => setSt(e.target.value)} onBlur={() => props.onChangeStart(st)} onKeyDown={(e) => enter(e, () => props.onChangeStart(st))} title="开始时间" />
        <span className="dim">→</span>
        <input className="tin edit-time" value={en} onChange={(e) => setEn(e.target.value)} onBlur={() => props.onChangeEnd(en)} onKeyDown={(e) => enter(e, () => props.onChangeEnd(en))} title="结束时间" />
        <span className="dim">{((seg.end - seg.start) / 1000).toFixed(2)}s</span>
        <span className="dim" style={{ marginLeft: 'auto' }}>Enter=下一句 · Shift+Enter=上一句 · Esc=退出输入</span>
      </div>
      <div className="editrow">
        <span className="editlab">{props.trackLabel}</span>
        <input className="edittext" value={text} onChange={(e) => { setText(e.target.value); props.onChangeText(e.target.value) }} onKeyDown={(e) => enter(e)} placeholder="（空）在此编辑本句文本" />
      </div>
      {(props.secondShow ?? !!props.secondSeg) && (
        <div className="editrow">
          <span className="editlab">{props.secondLabel || '副轨'}</span>
          <input className="edittext" value={text2} onChange={(e) => { setText2(e.target.value); props.onSecondText?.(e.target.value) }} onKeyDown={(e) => enter(e)} placeholder={props.secondSeg ? '（空）副轨文本' : '（空）输入文字 → 新建副轨并绑定'} />
        </div>
      )}
    </div>
  )
}
