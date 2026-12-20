const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, Menu, desktopCapturer } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { Readable } = require('node:stream')
const { pathToFileURL } = require('node:url')
const { spawn, spawnSync, execFileSync } = require('node:child_process')
const crypto = require('node:crypto')

const APP_DIR = path.join(__dirname, '..')
const CORE_DIR = path.join(APP_DIR, '..', 'core')

function findPython() {
  const cands = [
    process.env.BSUB_PYTHON,
    'C:\\Users\\Administrator\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe',
    'python',
    'python3',
  ].filter(Boolean)
  for (const p of cands) {
    try {
      if (p === 'python' || p === 'python3' || fs.existsSync(p)) return p
    } catch (e) { /* ignore */ }
  }
  return 'python'
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'bsub-media', privileges: { secure: true, supportFetchAPI: true, stream: true, bypassCSP: true } },
])

let win = null

// --- resident Python sidecar (keeps the ASR model warm between UI requests) ---
let sidecar = null
let sidecarSeq = 1
let sidecarBuf = ''
const sidecarWaiters = new Map()

function startSidecar() {
  if (sidecar && sidecar.exitCode === null && !sidecar.killed) return sidecar
  const py = findPython()
  const env = Object.assign({}, process.env, {
    PYTHONIOENCODING: 'utf-8',
    PYTHONPATH: CORE_DIR + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
  })
  const p = spawn(py, ['-u', '-m', 'bsub.sidecar'], { cwd: CORE_DIR, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  sidecar = p
  sidecarBuf = ''
  p.stdout.on('data', (d) => {
    sidecarBuf += d.toString('utf8')
    let i
    while ((i = sidecarBuf.indexOf('\n')) >= 0) {
      const line = sidecarBuf.slice(0, i)
      sidecarBuf = sidecarBuf.slice(i + 1)
      if (!line.trim()) continue
      try {
        const msg = JSON.parse(line)
        const w = sidecarWaiters.get(msg.id)
        if (w) { sidecarWaiters.delete(msg.id); w(msg) }
      } catch (e) { process.stderr.write('[sidecar] bad line: ' + line.slice(0, 200) + '\n') }
    }
  })
  p.stderr.on('data', (d) => { try { process.stderr.write(d) } catch (e) { /* ignore */ } })
  p.on('exit', () => {
    if (sidecar === p) sidecar = null
    const pend = Array.from(sidecarWaiters.values())
    sidecarWaiters.clear()
    for (const w of pend) w({ id: 0, ok: false, out: '', err: 'sidecar exited' })
  })
  p.on('error', (e) => { if (sidecar === p) sidecar = null; for (const w of sidecarWaiters.values()) w({ id: 0, ok: false, out: '', err: String(e) }); sidecarWaiters.clear() })
  return p
}

function runCoreSidecar(args) {
  return new Promise((resolve) => {
    let sc
    try { sc = startSidecar() } catch (e) { resolve({ ok: false, error: String(e) }); return }
    const id = sidecarSeq++
    sidecarWaiters.set(id, (msg) => {
      let json = null
      try { json = msg.out ? JSON.parse(msg.out) : null } catch (e) { /* not json */ }
      resolve({ ok: !!msg.ok, json, stdout: msg.out || '', stderr: msg.err || '' })
    })
    try { sc.stdin.write(JSON.stringify({ id, argv: args }) + '\n') }
    catch (e) { sidecarWaiters.delete(id); resolve({ ok: false, error: String(e) }) }
  })
}

app.on('will-quit', () => { try { if (sidecar) sidecar.kill() } catch (e) { /* ignore */ } })

// ---------- portable online update (version 0.01 -> 0.02 -> ...) ----------
function semverParts(v) { return String(v || '').split('.').map((x) => parseInt(x, 10) || 0) }
function appVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version || app.getVersion()
  } catch (e) { return app.getVersion() }
}
function isNewer(a, b) {
  const x = semverParts(a), y = semverParts(b)
  const n = Math.max(x.length, y.length)
  for (let i = 0; i < n; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 }
  return false
}
// 「覆盖发布」用：同版本号但 build 更大 → 也视为可更新（0.10 修订版 buildup）
function appBuild() {
  try { return parseInt(JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).bisubBuild || '0', 10) || 0 } catch (e) { return 0 }
}

function updateFeedCandidates() {
  const list = []
  if (process.env.BSUB_UPDATE_FEED) list.push(process.env.BSUB_UPDATE_FEED)
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'update-config.json'), 'utf8'))
    if (cfg.feed) list.push(cfg.feed)
  } catch (e) { /* ignore */ }
  list.push(path.join(APP_DIR, '..', 'releases', 'latest.json'))
  try { list.push(path.join(path.dirname(app.getPath('exe')), 'releases', 'latest.json')) } catch (e) {}
  try { list.push(path.join(path.dirname(app.getPath('exe')), 'latest.json')) } catch (e) {}
  return Array.from(new Set(list.filter(Boolean)))
}

async function loadFeed() {
  for (const f of updateFeedCandidates()) {
    try {
      if (/^https?:/i.test(f)) {
        const res = await net.fetch(f, { bypassCustomProtocolHandlers: true })
        if (!res.ok) continue
        const data = await res.json()
        return { data, base: f.slice(0, f.lastIndexOf('/') + 1), feed: f }
      }
      if (fs.existsSync(f)) {
        const data = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
        return { data, base: path.dirname(f) + path.sep, feed: f }
      }
    } catch (e) { /* try next */ }
  }
  return null
}

function resolveUpdateUrl(base, u) {
  if (/^https?:/i.test(u)) return u
  if (path.isAbsolute(u)) return u
  if (/^https?:/i.test(base)) return base + String(u).replace(/^\.\//, '')
  return path.join(base, u)
}

function pendingUpdateDir() { return path.join(app.getPath('userData'), 'updates', 'pending') }

function applyPendingUpdate() {
  try {
    const dir = pendingUpdateDir()
    const metaPath = path.join(dir, 'apply.json')
    if (!fs.existsSync(metaPath)) return null
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    const src = path.join(dir, 'files')
    if (!fs.existsSync(src)) { fs.rmSync(dir, { recursive: true, force: true }); return null }
    fs.cpSync(src, APP_DIR, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
    console.log('[update] applied v' + meta.version)
    return meta
  } catch (e) { console.error('[update] apply failed', e); return null }
}

function argValue(name) {
  const argv = process.argv || []
  const i = argv.indexOf(name)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#14161a',
    title: 'BiSub 双语字幕工作台 v' + appVersion(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  })
  if (argValue('--max') === '1') { try { win.maximize() } catch {} }
  const devUrl = process.env.VITE_DEV_SERVER_URL
  if (devUrl) {
    win.loadURL(devUrl)
  } else {
    win.loadFile(path.join(APP_DIR, 'dist', 'index.html'))
  }
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' } })
  win.webContents.on('console-message', (_e, _level, message) => { try { console.log('[console] ' + String(message).slice(0, 400)) } catch {} })
  win.webContents.once('did-finish-load', () => {
    const payload = { media: argValue('--open'), sub: argValue('--sub'), project: argValue('--project'),
      bilingual: argValue('--bilingual') === '1', at: argValue('--seek'), spec: argValue('--spec') === '1' }
    if (payload.media || payload.sub || payload.project) {
      setTimeout(() => win.webContents.send('open-path', payload), 400)
    }
    const shot = argValue('--shot')
    if (shot) {
      const delay = parseInt(argValue('--shot-delay') || '9000', 10)
      setTimeout(async () => {
        try {
          win.show()
          win.focus()
          await new Promise((r) => setTimeout(r, 600))
          const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1600, height: 1000 }, fetchWindowIcons: false })
          const src = argValue('--shot-page') === '1' ? null : (sources.find((s) => (s.name || '').startsWith('BiSub 双语字幕工作台 v')) || sources.find((s) => (s.name || '').includes('双语字幕工作台')) || sources.find((s) => (s.name || '').includes('BiSub 双语')))
          if (src && src.thumbnail && !src.thumbnail.isEmpty()) {
            fs.writeFileSync(shot, src.thumbnail.toPNG())
          } else {
            const img = await win.webContents.capturePage()
            if (img && !img.isEmpty()) fs.writeFileSync(shot, img.toPNG())
          }
        } catch (e) { fs.writeFileSync(shot + '.err.txt', String(e && e.stack || e)) }
        app.quit()
      }, delay)
    }
    if (argValue('--selftest-patch') === '1') {
      const wcp = win.webContents
      setTimeout(async () => {
        try {
          const ok = await wcp.executeJavaScript('(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent === "回写原ASS"); if (b) b.click(); return !!b })()')
          await new Promise((r) => setTimeout(r, 2500))
          const t = await wcp.executeJavaScript('(() => { const h = document.querySelector(".relisten h3"); return h ? h.innerText : null })()')
          const n = await wcp.executeJavaScript('document.querySelectorAll(".relisten .rrow").length')
          console.log('[selftest-patch] clicked=' + ok + ' rows=' + n + ' | ' + JSON.stringify(t))
        } catch (e) { console.log('[selftest-patch] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-restore-early') === '1') {
      const wcre = win.webContents
      setTimeout(async () => {
        try {
          const r = await wcre.executeJavaScript("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('恢复自动保存')); if(b){b.click(); return true} return false })()")
          console.log('[restore-early] clicked ' + r)
        } catch (e) { console.log('[restore-early] ERR ' + e) }
      }, 700)
      setTimeout(async () => {
        try {
          const sc = await wcre.capturePage(); if (sc) fs.writeFileSync('I:\\BiSub\\docs\\restore-early-cap.png', sc.toPNG())
          const st = await wcre.executeJavaScript("(() => { const v=document.querySelector('video'); const cs=[...document.querySelectorAll('canvas')].map(c=>({cls:c.className, sw:c.style.width, sh:c.style.height, sl:c.style.left, st:c.style.top})); return JSON.stringify({vw:v?v.clientWidth:0, vh:v?v.clientHeight:0, rs:v?v.readyState:0, t:v?v.currentTime:0, n:cs.length, cs}) })()")
          console.log('[restore-early] ' + st)
        } catch (e) { console.log('[restore-early] ERR ' + e) }
      }, 9000)
    }
    if (argValue('--selftest-restore-max') === '1') {
      const wcrm = win.webContents
      setTimeout(async () => {
        await wcrm.executeJavaScript("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('恢复自动保存')); if(b) b.click(); return !!b })()")
        console.log('[restore-max] clicked restore')
      }, 4000)
      setTimeout(() => { try { win.maximize() } catch (e) { /* ignore */ } console.log('[restore-max] maximized') }, 10000)
      setTimeout(async () => {
        try {
          const sc = await wcrm.capturePage()
          if (sc) fs.writeFileSync('I:\\BiSub\\docs\\restore-max-cap.png', sc.toPNG())
          const st = await wcrm.executeJavaScript("(() => { const v=document.querySelector('video'); const cs=[...document.querySelectorAll('canvas')].map(c=>({cls:c.className, w:c.width, h:c.height, sw:c.style.width, sh:c.style.height, sl:c.style.left, st:c.style.top})); return JSON.stringify({vw:v?v.clientWidth:0, vh:v?v.clientHeight:0, rs:v?v.readyState:0, t:v?v.currentTime:0, cs}) })()")
          console.log('[restore-max] ' + st)
        } catch (e) { console.log('[restore-max] ERR ' + e) }
      }, 15000)
    }
    if (argValue('--selftest-maxlater') === '1') {
      const wcmx = win.webContents
      setTimeout(() => { try { win.maximize() } catch (e) { /* ignore */ } console.log('[maxlater] maximized') }, 6000)
      setTimeout(async () => {
        try {
          const sc = await wcmx.capturePage()
          if (sc) fs.writeFileSync('I:\\BiSub\\docs\\maxlater-cap.png', sc.toPNG())
          const st = await wcmx.executeJavaScript("(() => { const v=document.querySelector('video'); const cs=[...document.querySelectorAll('canvas')].map(c=>({cls:c.className, w:c.width, h:c.height, sw:c.style.width, sh:c.style.height, sl:c.style.left, st:c.style.top})); return JSON.stringify({vw:v?v.clientWidth:0, vh:v?v.clientHeight:0, cs}) })()")
          console.log('[maxlater] ' + st)
        } catch (e) { console.log('[maxlater] ERR ' + e) }
      }, 16000)
    }
    if (argValue('--selftest-restore') === '1') {
      const wcr = win.webContents
      setTimeout(async () => {
        try {
          const clicked = await wcr.executeJavaScript("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('恢复自动保存')); if(b) { b.click(); return true } return false })()")
          console.log('[selftest-restore] clicked ' + clicked)
          for (let i = 0; i < 6; i++) {
            await new Promise((r) => setTimeout(r, 2000))
            const s = await wcr.executeJavaScript("(() => { const v=document.querySelector('video'); const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('生成播放代理')); return JSON.stringify({t:v?v.currentTime:null, rs:v?v.readyState:null, src:v?(v.currentSrc||'').slice(-90):null, vw:v?v.videoWidth:null, err: v&&v.error?v.error.message:null, ph: !!b, body:(document.body.innerText.match(/生成播放代理|已恢复自动保存的工程|探测媒体/)||[]).join(',')}) })()")
            console.log('[selftest-restore] +' + (i * 2) + 's ' + s)
            if (i === 1) { const sc = await wcr.capturePage(); if (sc) fs.writeFileSync('I:\\\\BiSub\\\\docs\\\\restore-cap.png', sc.toPNG()) }
            if (i === 4) { await wcr.executeJavaScript("(() => { const c=document.querySelector('canvas.jassub-canvas'); if(c) c.style.display='none'; return 1 })()"); const sc = await wcr.capturePage(); if (sc) fs.writeFileSync('I:\\\\BiSub\\\\docs\\\\restore-cap3.png', sc.toPNG()); console.log('[selftest-restore] hid canvas') }
            if (i === 3) { const sc = await wcr.capturePage(); if (sc) fs.writeFileSync('I:\\\\BiSub\\\\docs\\\\restore-cap2.png', sc.toPNG()); console.log('[selftest-restore] dump ' + await wcr.executeJavaScript("(() => { const v=document.querySelector('video'); const cs=[...document.querySelectorAll('canvas')].map(c=>({cls:c.className,w:c.width,h:c.height,sw:c.style.width,sh:c.style.height,sl:c.style.left,st:c.style.top,disp:c.style.display})); const ov=document.querySelector('.assoverlay'); return JSON.stringify({cww:v.clientWidth,cwh:v.clientHeight,rs:v.readyState,t:v.currentTime,paused:v.paused,cs,ov: ov?{w:ov.style.width,h:ov.style.height,html:ov.innerText.slice(0,40)}:null, faces:[...document.querySelectorAll('.assoverlay>div')].slice(0,2).map(d=>d.style.cssText.slice(0,150)),jr:!!window.__jass,jv:window.__jass?window.__jass._videoWidth:null}) })()")) }
            if (i === 2) { await wcr.executeJavaScript("(() => { const tr=document.querySelectorAll('table.cues tbody tr')[3]; if(tr&&tr.querySelector('td')) tr.querySelector('td').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); return 1 })()"); console.log('[selftest-restore] clicked row 4') }
          }
        } catch (e) { console.log('[selftest-restore] ERR ' + e) }
      }, 5000)
    }
    if (argValue('--selftest-state') === '1') {
      const wcs = win.webContents
      setTimeout(async () => {
        try {
          const r = await wcs.executeJavaScript("(() => { const v=document.querySelector('video'); return JSON.stringify({ time: v?v.currentTime:null, rs: v?v.readyState:null, src: v?(v.currentSrc||v.src||'').slice(-120):null, vw: v?v.videoWidth:null, paused: v?v.paused:null, err: v&&v.error?v.error.message:null, jass: !!window.__jass, jassReady: window.__jass?window.__jass._videoWidth:null, vis: document.visibilityState, title: document.title, nws: (document.body.innerText.match(/生成播放代理|已恢复自动保存|已对齐|[0-9]+ 条 · 已选/)||[]).slice(0,2) }) })()")
          console.log('[selftest-state] ' + r)
          const sc = await wcs.capturePage()
          if (sc) fs.writeFileSync('I:\\BiSub\\docs\\state-cap.png', sc.toPNG())
          console.log('[selftest-state] cap ' + (sc ? sc.getSize().width : 0))
        } catch (e) { console.log('[selftest-state] ERR ' + e) }
      }, 12000)
    }
    if (argValue('--selftest-jassshot') === '1') {
      const wch = win.webContents
      setTimeout(async () => {
        try {
          const dataUrl = await wch.executeJavaScript("(async()=>{ const j=window.__jass; await j.ready; const cap=await j.renderer._drawCapture(document.querySelector('video').currentTime); if(!cap||!cap.data) return ''; const c=document.createElement('canvas'); c.width=cap.width; c.height=cap.height; const ctx=c.getContext('2d'); ctx.putImageData(new ImageData(new Uint8ClampedArray(cap.data), cap.width, cap.height),0,0); return c.toDataURL('image/png') })()")
          if (dataUrl) fs.writeFileSync('I:\\BiSub\\docs\\jasscap-cur.png', Buffer.from(dataUrl.split(',')[1], 'base64'))
          console.log('[selftest-jassshot] ' + (dataUrl ? 'ok ' + dataUrl.length : 'empty'))
        } catch (e) { console.log('[selftest-jassshot] ERR ' + e) }
        app.quit()
      }, 10000)
    }
    if (argValue('--selftest-jass5') === '1') {
      const wcj = win.webContents
      setTimeout(async () => {
        try {
          const r = await wcj.executeJavaScript("(async()=>{ const v=document.querySelector('video'); let cs=null; try{ const f=new VideoFrame(v); cs=f.colorSpace?{matrix:f.colorSpace.matrix,fullRange:f.colorSpace.fullRange,primaries:f.colorSpace.primaries,transfer:f.colorSpace.transfer}:null; f.close(); }catch(e){cs=String(e)} let rs=null; try{ rs=window.__jass._computeRenderSize(592,333) }catch(e){rs=String(e)} return JSON.stringify({cs,rs,pf:window.__jass.prescaleFactor}) })()")
          console.log('[selftest-jass5] ' + r)
        } catch(e) { console.log('[selftest-jass5] ERR '+e) }
        app.quit()
      }, 8000)
    }
    if (argValue('--selftest-jass4') === '1') {
      const wcj = win.webContents
      setTimeout(async () => {
        try {
          const r = await wcj.executeJavaScript("(async()=>{ try { const j=window.__jass; await j.ready; const t=(window.__previewAss||'').replaceAll('方正准圆_GBK','FZZhunYuan_GB18030'); await j.renderer.setTrack(t); const v=document.querySelector('video'); await j.manualRender({mediaTime:v.currentTime,width:v.videoWidth,height:v.videoHeight},true); const cap=await j.renderer._drawCapture(46); let n=0; if(cap&&cap.data){for(let i=3;i<cap.data.length;i+=4) if(cap.data[i]>0)n++;} return JSON.stringify({nnz:n, w:cap&&cap.width,h:cap&&cap.height}) } catch(e){ return 'ERR '+e.name+': '+e.message } })()")
          console.log('[selftest-jass4] ' + r)
        } catch(e) { console.log('[selftest-jass4] ERR '+e) }
        setTimeout(() => app.quit(), 2000)
      }, 11000)
    }
    if (argValue('--selftest-jass3') === '1') {
      const wcj = win.webContents
      setTimeout(async () => {
        try {
          const r = await wcj.executeJavaScript("(async()=>{ let o={q:typeof window.queryLocalFonts}; try { o.perm=(await navigator.permissions.query({name:'local-fonts'})).state } catch(e){ o.permErr=e.name+': '+e.message } try { const fl=await window.queryLocalFonts(); o.count=fl.length; o.sample=fl.slice(0,3).map(x=>x.family+'/'+x.style); const names=['方正准圆_GBK','华康娃娃体W5(P)','DFMaruGothic-SB','方正粗圆_GBK','DFPMaruMoji-SL','华康少女文字W5(P)','@方正大标宋_GBK','@方正大黑_GBK','@方正综艺_GBK','方正小标宋_GBK','方正大黑_GBK','@方正准圆_GBK','华康少女文字W5(P)']; const nrm=x=>String(x||'').toLowerCase().replace(/[\\s_\\-()（）@]/g,''); o.want=names.map(w=>{const k=nrm(w).replace(/(gbk|gb18030|gb2312|w5|p)$/g,''); const c=fl.filter(x=>nrm(x.fullName).includes(k)||nrm(x.family).includes(k)).slice(0,3); return w+' => '+c.map(x=>x.family+'|'+x.fullName+'|'+x.style).join(' , ')}) } catch(e){ o.err=e.name+': '+e.message } return JSON.stringify(o) })()")
          console.log('[selftest-jass3] ' + r)
        } catch (e) { console.log('[selftest-jass3] ERR ' + e) }
        app.quit()
      }, 7000)
    }
    if (argValue('--selftest-jass2') === '1') {
      const wcj = win.webContents
      setTimeout(async () => {
        try {
          const r = await wcj.executeJavaScript("(async()=>{ try { const j=window.__jass; await j.ready; let out={}; try { await j.renderer.setTrack('test'); out.small='ok' } catch(e){ out.small=e.name+': '+e.message } ; try { await j.renderer.setTrack(window.__previewAss||''); out.big='ok' } catch(e){ out.big=e.name+': '+e.message }; return JSON.stringify(out) } catch(e){ return 'ERR '+e } })()")
          console.log('[selftest-jass2] ' + r)
        } catch (e) { console.log('[selftest-jass2] ERR ' + e) }
        app.quit()
      }, 9000)
    }
    if (argValue('--selftest-jass') === '1') {
      const wcj = win.webContents
      setTimeout(async () => {
        try {
          const r = await wcj.executeJavaScript("(async () => { try { const j=window.__jass; if(!j) return 'no jass'; await j.ready; const st=await j.renderer.getStyles(); const ev=await j.renderer.getEvents(); const act=ev.filter(x=>x.Start<=46000 && x.Start+x.Duration>46000).slice(0,5); const cap=await j.renderer._drawCapture(46); let px=null; if(cap && cap.data){ let n=0; const d=cap.data; for(let i=3;i<d.length;i+=4) if(d[i]>0)n++; px={w:cap.width,h:cap.height,nnz:n}; } return JSON.stringify({st:st.slice(0,20).map(x=>x.Name||x.name||x.Fontname), act, px, has46:(window.__previewAss||'').includes('给  久等了')}) } catch(e) { return 'ERR '+e } })()")
          console.log('[selftest-jass] ' + r)
        } catch (e) { console.log('[selftest-jass] ERR ' + e) }
        app.quit()
      }, 9000)
    }
    if (argValue('--selftest-edittxt') === '1') {
      const wcf = win.webContents
      const slf = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          await wcf.executeJavaScript("(() => { const rows=[...document.querySelectorAll('table.cues tbody tr')]; const inp=rows[2].querySelector('input.ttext'); inp.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true})); return 1 })()")
          await slf(200)
          const a = await wcf.executeJavaScript("(() => { const i=document.activeElement; return {tag:i.tagName, cls:i.className, sel:window.__bsub.state().selected.length} })()")
          console.log('[selftest-edittxt] afterDblclick ' + JSON.stringify(a))
          await wcf.executeJavaScript("(() => { const rows=[...document.querySelectorAll('table.cues tbody tr')]; const inp=rows[2].querySelector('input.ttext'); inp.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); const r=rows[6].getBoundingClientRect(); window.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:Math.round(r.left+20),clientY:Math.round(r.top+r.height/2)})); window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true})); return 1 })()")
          await slf(300)
          const b = await wcf.executeJavaScript("(() => { const i=document.activeElement; return {tag:i.tagName, cls:i.className, sel:window.__bsub.state().selected.length} })()")
          console.log('[selftest-edittxt] afterTextDrag ' + JSON.stringify(b))
          await wcf.executeJavaScript("(() => { const rows=[...document.querySelectorAll('table.cues tbody tr')]; rows[5].querySelector('td').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true})); return 1 })()")
          await slf(200)
          const c = await wcf.executeJavaScript("(() => { const i=document.activeElement; return {tag:i.tagName, sel:window.__bsub.state().selected.length} })()")
          console.log('[selftest-edittxt] afterClickOtherRow ' + JSON.stringify(c))
        } catch (e) { console.log('[selftest-edittxt] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-dragsel') === '1') {
      const wcd = win.webContents
      const sld = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const a = await wcd.executeJavaScript("(() => { const rows=[...document.querySelectorAll('table.cues tbody tr')]; const inp=rows[2].querySelector('input.ttext'); inp && inp.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); const st=window.__bsub.state(); return {sel: st.selected.length, active: document.activeElement.tagName} })()")
          console.log('[selftest-dragsel] singleClick ' + JSON.stringify(a))
          await sld(200)
          console.log('[selftest-dragsel] singleClickAfter sel=' + JSON.stringify(await wcd.executeJavaScript('window.__bsub.state().selected.length')))
          const b = await wcd.executeJavaScript("(() => { const rows=[...document.querySelectorAll('table.cues tbody tr')]; const r1=rows[1].getBoundingClientRect(), r2=rows[6].getBoundingClientRect(); rows[1].querySelector('td').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); window.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:Math.round(r2.left+20),clientY:Math.round(r2.top+r2.height/2)})); window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true})); return {from: Math.round(r1.top), to: Math.round(r2.top)} })()")
          await sld(300)
          const c = await wcd.executeJavaScript("(() => { const st=window.__bsub.state(); return {sel: st.selected.length, first: st.selected[0], last: st.selected[st.selected.length-1]} })()")
          console.log('[selftest-dragsel] afterDrag ' + JSON.stringify(b) + ' ' + JSON.stringify(c))
        } catch (e) { console.log('[selftest-dragsel] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-multisel') === '1') {
      const wcm = win.webContents
      const slm = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const r0 = await wcm.executeJavaScript("(() => { const rows=[...document.querySelectorAll('table.cues tbody tr')]; const ev=(el,o)=>el.dispatchEvent(new MouseEvent('mousedown',Object.assign({bubbles:true,cancelable:true,button:0},o))); ev(rows[0].querySelector('td')); ev(rows[3].querySelector('td'),{shiftKey:true}); return {rows: rows.length} })()")
          await slm(400)
          const r1 = await wcm.executeJavaScript("(() => { const st=window.__bsub.state(); return {sel: st.selected.length, first: st.selected[0], last: st.selected[st.selected.length-1]} })()")
          console.log('[selftest-multisel] afterShiftClick ' + JSON.stringify(r0) + ' ' + JSON.stringify(r1))
          await wcm.executeJavaScript("(() => { const rows=[...document.querySelectorAll('table.cues tbody tr')]; rows[4].querySelector('td').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0,ctrlKey:true})); return 1 })()")
          await slm(200)
          const r2 = await wcm.executeJavaScript("(() => window.__bsub.state().selected.length)()")
          console.log('[selftest-multisel] afterCtrlClick sel=' + r2)
          const r3 = await wcm.executeJavaScript("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent==='重排所选'); if(!b) return 'nobtn'; b.click(); return 'clicked' })()")
          await slm(1200)
          console.log('[selftest-multisel] resplit ' + r3 + ' ' + JSON.stringify(await wcm.executeJavaScript("document.body.innerText.match(/已重排所选分句[^\\n]*/)?.[0] || null")))
          console.log('[selftest-multisel] immediate ' + JSON.stringify(await wcm.executeJavaScript("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent==='重排所选'); return {disabled:!!(b&&b.disabled)} })()")))
          await slm(4500)
          console.log('[selftest-multisel] afterClear ' + JSON.stringify(await wcm.executeJavaScript("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent==='重排所选'); return {disabled:!!(b&&b.disabled), stillMsg:document.body.innerText.includes('已重排所选分句')} })()")))
        } catch (e) { console.log('[selftest-multisel] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-addsec') === '1') {
      const wca = win.webContents
      const sla = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const r0 = await wca.executeJavaScript("(() => { const trs=[...document.querySelectorAll('table.cues tbody tr')]; const tr=trs.find(x=>[...x.querySelectorAll('input.ttext')].some(i=>i.value.trim()==='做了？')); if(!tr) return {found:false}; tr.querySelector('td').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); const inp=tr.querySelectorAll('input.ttext')[1]; return {found:true, secDisabled: inp? inp.disabled : null, ph: inp? inp.placeholder : null} })()")
          await sla(500)
          const r1 = await wca.executeJavaScript("(() => { const ii=[...document.querySelectorAll('input.edittext')]; const st=window.__bsub.state(); return {n:ii.length, vals:ii.map(x=>x.value), ph:ii.map(x=>x.placeholder), sel:st.selected} })()")
          console.log('[selftest-addsec] selected ' + JSON.stringify(r0) + ' editbox=' + JSON.stringify(r1))
          await wca.executeJavaScript("(() => { const ii=[...document.querySelectorAll('input.edittext')]; const i=ii[1]; if(!i) return 0; const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(i,'テストです'); i.dispatchEvent(new Event('input',{bubbles:true})); return 1 })()")
          await sla(500)
          const r2 = await wca.executeJavaScript("(() => { const st=window.__bsub.state(); const p=st.project; const b=(p.bindings||[]).find(x=>x.main==='m-0426'); const et=p.tracks.find(t=>t.role==='secondary'); const e=b?et.segments.find(x=>x.id===b.ext):null; return {bindings:p.bindings.length, ext: et.segments.length, newBinding:b||null, text:e?e.text:null, segs: p.tracks[0].segments.length} })()")
          console.log('[selftest-addsec] afterType ' + JSON.stringify(r2))
        } catch (e) { console.log('[selftest-addsec] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-type') === '1') {
      const wct2 = win.webContents
      const slt2 = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const info = await wct2.executeJavaScript("(() => { const tr=document.querySelector('table.cues tbody tr'); const inp=tr.querySelectorAll('input.ttext')[0]; inp.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); inp.focus(); return {val: inp.value, tag: document.activeElement.tagName, cls: inp.className} })()")
          console.log('[selftest-type] focused ' + JSON.stringify(info))
          await slt2(300)
          wct2.sendInputEvent({ type: 'keyDown', keyCode: 'A' })
          wct2.sendInputEvent({ type: 'char', keyCode: 'A' })
          wct2.sendInputEvent({ type: 'keyUp', keyCode: 'A' })
          await slt2(300)
          const after = await wct2.executeJavaScript("(() => { const i=document.activeElement; return {val: i.value, tag: i.tagName, cls: i.className} })()")
          console.log('[selftest-type] afterCharInList ' + JSON.stringify(after))
          await wct2.executeJavaScript("(() => { const i=document.querySelector('input.edittext'); i.focus(); return 1 })()")
          await slt2(200)
          wct2.sendInputEvent({ type: 'keyDown', keyCode: 'B' })
          wct2.sendInputEvent({ type: 'char', keyCode: 'B' })
          wct2.sendInputEvent({ type: 'keyUp', keyCode: 'B' })
          await slt2(300)
          const after2 = await wct2.executeJavaScript("(() => { const i=document.activeElement; const st=window.__bsub.state(); return {val: i.value, tag: i.tagName, cls: i.className, sel: st.selected, seg0: st.project.tracks.find(t=>t.role==='main').segments[0].text} })()")
          console.log('[selftest-type] afterCharInEdit ' + JSON.stringify(after2))
        } catch (e) { console.log('[selftest-type] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-editbox') === '1') {
      const wce = win.webContents
      const sle = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          await wce.executeJavaScript("(() => { const tr=document.querySelector('table.cues tbody tr'); tr.querySelector('td').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})); return 1 })()")
          await sle(400)
          const a = await wce.executeJavaScript("(() => { const ii=[...document.querySelectorAll('input.edittext')]; const st=window.__bsub.state(); return ii.length ? {vals: ii.map(x=>x.value), sel:st.selected, times:[...document.querySelectorAll('input.edit-time')].map(x=>x.value), lab:[...document.querySelectorAll('.editlab')].map(x=>x.textContent)} : null })()")
          console.log('[selftest-editbox] after-select ' + JSON.stringify(a))
          await wce.executeJavaScript("(() => { const i=document.querySelector('input.edittext'); i.focus(); const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(i,'改一下'); i.dispatchEvent(new Event('input',{bubbles:true})); i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})); return 1 })()")
          await sle(500)
          const b = await wce.executeJavaScript("(() => { const i=document.querySelector('input.edittext'); const st=window.__bsub.state(); return {val:i && i.value, sel:st.selected, seg0:st.project.tracks.find(t=>t.id==='main').segments[0].text} })()")
          console.log('[selftest-editbox] after-enter ' + JSON.stringify(b))
          try { const img = await wce.capturePage(); if (img && !img.isEmpty()) fs.writeFileSync('I:\\BiSub\\docs\\shot-18.png', img.toPNG()) } catch (e2) {}
        } catch (e) { console.log('[selftest-editbox] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-space') === '1') {
      const wcs2 = win.webContents
      const sls = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const rr = await wcs2.executeJavaScript('(() => { const r = document.querySelector("table.cues tbody tr").getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })()')
          const cx = Math.round(rr[0] + rr[2] * 0.6), cy = Math.round(rr[1] + rr[3] / 2)
          wcs2.sendInputEvent({ type: 'mouseMove', x: cx, y: cy })
          wcs2.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 })
          wcs2.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 })
          await sls(500)
          const before = await wcs2.executeJavaScript('(() => { const i=document.activeElement; const v=document.querySelector("video"); return {tag:i.tagName, val:i.value, paused:v.paused} })()')
          wcs2.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wcs2.sendInputEvent({ type: 'char', keyCode: ' ' })
          wcs2.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sls(400)
          const afterSpace = await wcs2.executeJavaScript('(() => { const v=document.querySelector("video"); const i=document.activeElement; return {paused:v.paused, val:i.tagName==="INPUT"?i.value:null, t:Math.round(v.currentTime*1000)} })()')
          console.log('[selftest-space] before=' + JSON.stringify(before) + ' afterSpaceInInput=' + JSON.stringify(afterSpace))
          wcs2.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
          wcs2.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
          await sls(200)
          wcs2.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wcs2.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sls(400)
          console.log('[selftest-space] afterEscapeSpace=' + JSON.stringify(await wcs2.executeJavaScript('(() => { const v=document.querySelector("video"); return {paused:v.paused, t:Math.round(v.currentTime*1000), tag:document.activeElement.tagName} })()')))
          wcs2.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wcs2.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sls(200)
          const rect = await wcs2.executeJavaScript('(() => { const r=document.querySelector("canvas.wave").getBoundingClientRect(); return [r.left,r.top,r.width,r.height] })()')
          const v0 = await wcs2.executeJavaScript('window.__bsub.state().view')
          const sp = (v0.e - v0.s)
          const cue = await wcs2.executeJavaScript('window.__bsub.state().project.tracks.find(t=>t.role==="main").segments[0]')
          const fx = (cue.start - v0.s) / sp
          const bx = Math.round(rect[0] + rect[2] * fx + 15)
          const by = Math.round(rect[1] + 24)
          wcs2.sendInputEvent({ type: 'mouseMove', x: bx, y: by })
          wcs2.sendInputEvent({ type: 'mouseDown', x: bx, y: by, button: 'left', clickCount: 1 })
          wcs2.sendInputEvent({ type: 'mouseUp', x: bx, y: by, button: 'left', clickCount: 1 })
          await sls(500)
          const got = await wcs2.executeJavaScript('(() => { const i=document.querySelector("input.spectext"); const st=window.__bsub.state().project.tracks.find(t=>t.role==="main").segments[0]; return i ? {value:i.value, focused:document.activeElement===i, start:st.start, end:st.end} : {none:true, start:st.start, end:st.end} })()')
          console.log('[selftest-space] textboxClick=' + JSON.stringify(got))
          wcs2.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wcs2.sendInputEvent({ type: 'char', keyCode: ' ' })
          wcs2.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sls(300)
          console.log('[selftest-space] afterSpaceInBox=' + JSON.stringify(await wcs2.executeJavaScript('(() => { const i=document.querySelector("input.spectext"); const v=document.querySelector("video"); return {val:i && i.value, paused:v.paused} })()')))
        } catch (e) { console.log('[selftest-space] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-wheel') === '1') {
      const wcw = win.webContents
      const slw = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const v0 = await wcw.executeJavaScript("(() => { const s=window.__bsub.state().view; return s ? [s.s, s.e] : null })()")
          await wcw.executeJavaScript("(() => { const c=document.querySelector('canvas.wave'); const r=c.getBoundingClientRect(); c.dispatchEvent(new WheelEvent('wheel',{deltaY:100,bubbles:true,cancelable:true,clientX:r.left+r.width/2,clientY:r.top+40})); return 1 })()")
          await slw(400)
          const v1 = await wcw.executeJavaScript("(() => { const s=window.__bsub.state().view; return s ? [s.s, s.e] : null })()")
          await wcw.executeJavaScript("(() => { const c=document.querySelector('canvas.wave'); const r=c.getBoundingClientRect(); c.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,ctrlKey:true,bubbles:true,cancelable:true,clientX:r.left+r.width*0.5,clientY:r.top+40})); return 1 })()")
          await slw(400)
          const v2 = await wcw.executeJavaScript("(() => { const s=window.__bsub.state().view; return s ? [s.s, s.e] : null })()")
          console.log('[selftest-wheel] v0=' + JSON.stringify(v0) + ' afterWheel=' + JSON.stringify(v1) + ' afterCtrlWheel=' + JSON.stringify(v2))
        } catch(e) { console.log('[selftest-wheel] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-next') === '1') {
      const wcn = win.webContents
      const sln = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          await wcn.executeJavaScript("(() => { const c=document.querySelector('canvas.wave'); const r=c.getBoundingClientRect(); const x=r.left+r.width*0.38, y=r.top+24; c.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,clientX:x,clientY:y})); return 1 })()")
          await sln(500)
          const v1 = await wcn.executeJavaScript("document.querySelector('input.spectext')?.value")
          await wcn.executeJavaScript("(() => { const i=document.querySelector('input.spectext'); const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(i, '你好啊'); i.dispatchEvent(new Event('input',{bubbles:true})); i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})); return 1 })()")
          await sln(700)
          const o2 = await wcn.executeJavaScript("(() => { const i=document.querySelector('input.spectext'); const st=window.__bsub.state(); return { input: i && i.value, focused: document.activeElement===i, seg0: st.project.tracks.find(t=>t.id==='main').segments[0].text, sel: st.selected, t: Math.round(document.querySelector('video').currentTime*1000) } })()")
          console.log('[selftest-next] first=' + JSON.stringify(v1) + ' afterEnter=' + JSON.stringify(o2))
          await wcn.executeJavaScript("(() => { const i=document.querySelector('input.spectext'); i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true,cancelable:true})); return 1 })()")
          await sln(500)
          const v3 = await wcn.executeJavaScript("document.querySelector('input.spectext')?.value")
          console.log('[selftest-next] afterShiftEnter=' + JSON.stringify(v3))
        } catch(e) { console.log('[selftest-next] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-textbox') === '1') {
      const wct = win.webContents
      const slt = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          await wct.executeJavaScript("(() => { const c=document.querySelector('canvas.wave'); const r=c.getBoundingClientRect(); const x=r.left+r.width*0.38, y=r.top+24; c.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,clientX:x,clientY:y})); return 1 })()")
          await slt(500)
          const got = await wct.executeJavaScript("(() => { const i=document.querySelector('input.spectext'); return i ? {value:i.value, focused: document.activeElement===i} : null })()")
          console.log('[selftest-textbox] after-dblclick ' + JSON.stringify(got))
          await wct.executeJavaScript("(() => { const i=document.querySelector('input.spectext'); if(!i) return 0; const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(i, i.value + '!'); i.dispatchEvent(new Event('input',{bubbles:true})); i.blur(); return 1 })()")
          await slt(500)
          const after = await wct.executeJavaScript("window.__bsub.state().project.tracks.find(t=>t.id==='main').segments[0].text")
          console.log('[selftest-textbox] after-edit ' + JSON.stringify(after))
        } catch(e) { console.log('[selftest-textbox] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-undo') === '1') {
      const wcz = win.webContents
      const slz = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const before = await wcz.executeJavaScript("window.__bsub.state().project.tracks.find(t=>t.id==='main').segments[0].text")
          await wcz.executeJavaScript("(() => { const inp = document.querySelector('table.cues tbody tr input.ttext'); const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; inp.focus(); setter.call(inp, inp.value + 'X'); inp.dispatchEvent(new Event('input', { bubbles: true })); return 1 })()")
          await slz(400)
          const edited = await wcz.executeJavaScript("window.__bsub.state().project.tracks.find(t=>t.id==='main').segments[0].text")
          await wcz.executeJavaScript("(() => { const inp=document.querySelector('table.cues tbody tr input.ttext'); inp.dispatchEvent(new KeyboardEvent('keydown',{key:'z',code:'KeyZ',ctrlKey:true,bubbles:true,cancelable:true})); return 1 })()")
          await slz(400)
          const undone = await wcz.executeJavaScript("window.__bsub.state().project.tracks.find(t=>t.id==='main').segments[0].text")
          console.log('[selftest-undo] before=' + JSON.stringify(before) + ' edited=' + JSON.stringify(edited) + ' undone=' + JSON.stringify(undone))
        } catch (e) { console.log('[selftest-undo] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-qa') === '1') {
      const wcq = win.webContents
      const slq = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          await wcq.executeJavaScript('(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent==="双语双列"); if(b) b.click(); return !!b })()')
          await slq(700)
          const before = await wcq.executeJavaScript('(() => { const st=window.__bsub.state(); const p=st.project; const mt=p.tracks.find(t=>t.role==="main"); const s19=mt.segments[18]; const bd=(p.bindings||[]).find(b=>b.main===s19.id); const et=p.tracks.find(t=>t.role==="secondary"); const e=et.segments.find(x=>x.id===(bd&&bd.ext)); return {mid:s19.id, mainText:s19.text, eid:e&&e.id, extText:e&&e.text} })()')
          console.log('[selftest-qa] before ' + JSON.stringify(before))
          const rr = await wcq.executeJavaScript('(() => { const r=document.querySelectorAll("table.cues tbody tr")[18].getBoundingClientRect(); return [r.left,r.top,r.width,r.height] })()')
          const cx = Math.round(rr[0]+rr[2]*0.3), cy = Math.round(rr[1]+rr[3]/2)
          wcq.sendInputEvent({type:'mouseMove',x:cx,y:cy}); wcq.sendInputEvent({type:'mouseDown',x:cx,y:cy,button:'left',clickCount:1}); wcq.sendInputEvent({type:'mouseUp',x:cx,y:cy,button:'left',clickCount:1})
          await slq(500)
          await wcq.executeJavaScript('(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent==="校对(识别)"); if(b) b.click(); return !!b })()')
          let h3 = null
          for (let i = 0; i < 90; i++) { await slq(1000); h3 = await wcq.executeJavaScript('(() => { const h=document.querySelector(".relisten h3"); return h ? h.innerText : null })()'); if (h3 && h3.includes("识别")) break }
          console.log('[selftest-qa] panel=' + JSON.stringify(h3 && h3.slice(0,200)))
          const nb = await wcq.executeJavaScript('(() => { const bs=[...document.querySelectorAll("button")].filter(x=>x.textContent==="采用"); if(bs.length){bs[0].click(); return bs.length} return 0 })()')
          console.log('[selftest-qa] adopt-buttons=' + nb)
          await slq(800)
          const after = await wcq.executeJavaScript('(() => { const st=window.__bsub.state(); const p=st.project; const mt=p.tracks.find(t=>t.role==="main"); const s19=mt.segments[18]; const et=p.tracks.find(t=>t.role==="secondary"); const e=et.segments.find(x=>x.id===' + JSON.stringify(before.eid) + '); return {mainText:s19.text, extText:e&&e.text} })()')
          console.log('[selftest-qa] after ' + JSON.stringify(after))
        } catch (e) { console.log('[selftest-qa] ERR ' + e) }
        app.quit()
      }, 7000)
    }
    if (argValue('--selftest-stop') === '1') {
      const wcs = win.webContents
      const sl = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const rr = await wcs.executeJavaScript('(() => { const r = document.querySelector("table.cues tbody tr").getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })()')
          const cx = Math.round(rr[0] + rr[2] * 0.6), cy = Math.round(rr[1] + rr[3] / 2)
          wcs.sendInputEvent({ type: 'mouseMove', x: cx, y: cy })
          wcs.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 })
          wcs.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 })
          await sl(500)
          await wcs.executeJavaScript('document.activeElement && document.activeElement.blur && document.activeElement.blur()')
          await sl(150)
          wcs.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wcs.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sl(500)
          console.log('[selftest-stop] after-space ' + JSON.stringify(await wcs.executeJavaScript('(() => { const v=document.querySelector("video"); return {paused:v.paused, t:Math.round(v.currentTime*1000), active: document.activeElement && document.activeElement.tagName} })()')))
          await sl(2500)
          console.log('[selftest-stop] after-2500 ' + JSON.stringify(await wcs.executeJavaScript('(() => { const v=document.querySelector("video"); return {paused:v.paused, t:Math.round(v.currentTime*1000)} })()')))
          // ▶ button path (playCue)
          await wcs.executeJavaScript('(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent==="▶"); if(b) b.click(); return !!b })()')
          await sl(500)
          console.log('[selftest-stop] playbtn-500 ' + JSON.stringify(await wcs.executeJavaScript('(() => { const v=document.querySelector("video"); return {paused:v.paused, t:Math.round(v.currentTime*1000)} })()')))
          await sl(2500)
          console.log('[selftest-stop] playbtn-3000 ' + JSON.stringify(await wcs.executeJavaScript('(() => { const v=document.querySelector("video"); return {paused:v.paused, t:Math.round(v.currentTime*1000)} })()')))
          // 双语双列 view path: click view toggle, select row, space
          await wcs.executeJavaScript('(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent==="双语双列"); if(b) b.click(); return !!b })()')
          await sl(600)
          const rr2 = await wcs.executeJavaScript('(() => { const r = document.querySelector("table.cues tbody tr").getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })()')
          const cx2 = Math.round(rr2[0] + rr2[2] * 0.3), cy2 = Math.round(rr2[1] + rr2[3] / 2)
          wcs.sendInputEvent({ type: 'mouseMove', x: cx2, y: cy2 })
          wcs.sendInputEvent({ type: 'mouseDown', x: cx2, y: cy2, button: 'left', clickCount: 1 })
          wcs.sendInputEvent({ type: 'mouseUp', x: cx2, y: cy2, button: 'left', clickCount: 1 })
          await sl(500)
          await wcs.executeJavaScript('document.activeElement && document.activeElement.blur && document.activeElement.blur()')
          await sl(150)
          wcs.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wcs.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sl(500)
          console.log('[selftest-stop] bilingual-space ' + JSON.stringify(await wcs.executeJavaScript('(() => { const v=document.querySelector("video"); return {paused:v.paused, t:Math.round(v.currentTime*1000), sel: document.querySelectorAll("tr.sel").length} })()')))
          await sl(2500)
          console.log('[selftest-stop] bilingual-stop ' + JSON.stringify(await wcs.executeJavaScript('(() => { const v=document.querySelector("video"); return {paused:v.paused, t:Math.round(v.currentTime*1000)} })()')))
        } catch (e) { console.log('[selftest-stop] ERR ' + e) }
        app.quit()
      }, 6500)
    }
    if (argValue('--selftest-replace') === '1') {
      const wcr = win.webContents
      const sleep3 = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          await wcr.executeJavaScript('(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent==="替换"); if(b) b.click(); return !!b })()')
          await sleep3(400)
          await wcr.executeJavaScript(`(() => {
            const ins = [...document.querySelectorAll('input[placeholder]')]
            const set = (el, v) => { const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) }
            const fi = ins.find(x => x.placeholder.includes('查找')); const ri = ins.find(x => x.placeholder.includes('替换为'))
            if (fi && ri) { set(fi, '你'); set(ri, '您') }
            return !!fi
          })()`)
          await sleep3(300)
          await wcr.executeJavaScript('(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent==="全部替换"); if(b) b.click(); return !!b })()')
          await sleep3(800)
          const msg = await wcr.executeJavaScript('document.body.innerText.match(/替换了\\s*\\d+\\s*条/)?.[0] || null')
          console.log('[selftest-replace] msg=' + JSON.stringify(msg))
          const left = await wcr.executeJavaScript('window.__bsub.state().project.tracks.find(t=>t.id==="main").segments.filter(s=>s.text.includes("你")).length')
          console.log('[selftest-replace] remaining 你=' + left)
        } catch (e) { console.log('[selftest-replace] ERR ' + e) }
        app.quit()
      }, 7000)
    }
    if (argValue('--selftest-update') === '1') {
      const wcu = win.webContents
      const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms))
      setTimeout(async () => {
        try {
          const v0 = await wcu.executeJavaScript('document.body.innerText.includes("发现新版本")')
          console.log('[selftest-update] modal-shown=' + v0 + ' version=' + app.getVersion())
          const topTxt = await wcu.executeJavaScript('document.body.innerText.slice(0, 200)')
          console.log('[selftest-update] top=' + JSON.stringify(String(topTxt)))
          const mo = await wcu.executeJavaScript('(() => { const s=[...document.querySelectorAll("select")].find(x=>(x.title||"").includes("ASR 模型")); return s ? [...s.options].map(o=>o.textContent) : [] })()')
          console.log('[selftest-update] model-options=' + JSON.stringify(mo))
          if (!v0) { app.quit(); return }
          const txt = await wcu.executeJavaScript('document.body.innerText')
          console.log('[selftest-update] modal-text=' + JSON.stringify(String(txt).slice(0, 500)))
          await wcu.executeJavaScript('(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.includes("下载并更新")); if (b) b.click(); return !!b })()')
          await sleep2(4000)
          const t2 = await wcu.executeJavaScript('document.body.innerText')
          console.log('[selftest-update] after-download=' + JSON.stringify(String(t2).slice(0, 400)))
          await wcu.executeJavaScript('(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.includes("立即重启")); if (b) b.click(); return !!b })()')
          await sleep2(2000)
        } catch (e) { console.log('[selftest-update] ERR ' + e) }
        app.quit()
      }, 8000)
    }
    if (argValue('--selftest') === '1') {
      const wc = win.webContents
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const read = async (label) => {
        try {
          const r = await wc.executeJavaScript(`(() => {
            const tr = document.querySelector('table.cues tbody tr');
            const ins = tr ? tr.querySelectorAll('input.tin') : [];
            const v = document.querySelector('video');
            const hint = document.querySelector('.wavehint');
            return { start: ins[0] ? ins[0].value : null, end: ins[1] ? ins[1].value : null,
                     hint: hint ? hint.innerText.slice(0, 90) : null, paused: v ? v.paused : null,
                     t: v ? Math.round(v.currentTime * 1000) : null, sel: document.querySelectorAll('tr.sel').length,
                     ext0: (() => { try { const st = window.__bsub && window.__bsub.state(); if (!st || !st.project) return null; const e = st.project.tracks.find((t) => t.role === 'secondary'); return e && e.segments[0] ? [e.segments[0].start, e.segments[0].end] : null } catch (er) { return 'err' } })() }
          })()`)
          console.log('[selftest] ' + label + ' ' + JSON.stringify(r))
          return r
        } catch (e) { console.log('[selftest] read-err ' + e); return null }
      }
      const click = (x, y, button) => {
        wc.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) })
        wc.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button, clickCount: 1 })
        wc.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button, clickCount: 1 })
      }
      setTimeout(async () => {
        try {
          await read('before')
          const rect = await wc.executeJavaScript('(() => { const r = document.querySelector("canvas.wave").getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })()')
          console.log('[selftest] rect ' + JSON.stringify(rect))
          const rowr = await wc.executeJavaScript('(() => { const r = document.querySelector("table.cues tbody tr").getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })()')
          console.log('[selftest] rowrect ' + JSON.stringify(rowr))
          click(rowr[0] + rowr[2] * 0.6, rowr[1] + rowr[3] / 2, 'left')
          await sleep(500)
          await read('after-row-click')
          const v = await wc.executeJavaScript('(() => { const e = document.querySelector(".wavehint").innerText; const m = e.match(/视窗 ([0-9:.]+)–([0-9:.]+)/); return m ? [m[1], m[2]] : null })()')
          console.log('[selftest] view-labels ' + JSON.stringify(v))
          // 新逻辑：输入框里空格=空格，先 Exit 输入框（blur）再用空格播放
          await wc.executeJavaScript('document.activeElement && document.activeElement.blur && document.activeElement.blur()')
          await sleep(150)
          wc.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wc.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sleep(400)
          await read('after-space-from-input-focus')
          wc.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wc.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sleep(300)
          await read('after-space-pause')
          click(rect[0] + ((94300 - 92930) / 4800) * rect[2], rect[1] + rect[3] / 2, 'left')
          await sleep(500)
          await read('after-left-click')
          click(rect[0] + ((96500 - 92930) / 4800) * rect[2], rect[1] + rect[3] / 2, 'right')
          await sleep(500)
          await read('after-right-click')
          wc.sendInputEvent({ type: 'mouseWheel', x: Math.round(rect[0] + rect[2] / 2), y: Math.round(rect[1] + rect[3] / 2), deltaX: 0, deltaY: -300, wheelTicksY: 3, canScroll: true })
          await sleep(500)
          await read('after-wheel')
          wc.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
          wc.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
          await sleep(800)
          await read('after-space')
          await sleep(2800)
          await read('after-space-auto-stop')
          await wc.executeJavaScript('(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent === "检查"); if (b) b.click(); return !!b })()')
          await sleep(1500)
          const qp = await wc.executeJavaScript('(() => { const h = document.querySelector(".relisten h3"); return h ? h.innerText : null })()')
          console.log('[selftest] qa-panel ' + JSON.stringify(qp))
        } catch (e) { console.log('[selftest] ERR ' + (e && e.stack || e)) }
        app.quit()
      }, parseInt(argValue('--selftest-delay') || '6500', 10))
    }
  })
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null)
  const MIME = {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
    '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
    '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac',
    '.m2ts': 'video/mp2t', '.ts': 'video/mp2t',
  }
  protocol.handle('bsub-media', (request) => {
    try {
      const u = new URL(request.url)
      const p = decodeURIComponent(u.searchParams.get('p') || '')
      if (!p) return new Response('bad request', { status: 400 })
      if (!fs.existsSync(p)) return new Response('not found', { status: 404 })
      const stat = fs.statSync(p)
      const mime = MIME[path.extname(p).toLowerCase()] || 'application/octet-stream'
      const range = request.headers.get('range')
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range)
        let start = 0, end = stat.size - 1
        if (m) {
          if (m[1] === '' && m[2] !== '') { start = Math.max(0, stat.size - parseInt(m[2], 10)); end = stat.size - 1 }
          else { start = parseInt(m[1] || '0', 10); end = m[2] ? parseInt(m[2], 10) : stat.size - 1 }
        }
        end = Math.min(end, stat.size - 1)
        if (start > end || start >= stat.size) return new Response('range not satisfiable', { status: 416, headers: { 'Content-Range': 'bytes */' + stat.size } })
        const stream = fs.createReadStream(p, { start, end })
        return new Response(Readable.toWeb(stream), { status: 206, headers: {
          'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size, 'Accept-Ranges': 'bytes',
          'Content-Length': String(end - start + 1), 'Content-Type': mime, 'Cache-Control': 'no-store',
        } })
      }
      const stream = fs.createReadStream(p)
      return new Response(Readable.toWeb(stream), { status: 200, headers: {
        'Content-Length': String(stat.size), 'Accept-Ranges': 'bytes', 'Content-Type': mime,
      } })
    } catch (e) {
      return new Response(String(e), { status: 500 })
    }
  })

  ipcMain.handle('dialog:openMedia', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择视频或音轨',
      properties: ['openFile'],
      filters: [
        { name: '媒体', extensions: ['mp4', 'mkv', 'm2ts', 'ts', 'mov', 'webm', 'avi', 'mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg', 'opus', 'mka'] },
        { name: '全部', extensions: ['*'] },
      ],
    })
    return r.canceled ? null : r.filePaths[0]
  })

  ipcMain.handle('dialog:openSubtitle', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '导入字幕',
      properties: ['openFile'],
      filters: [{ name: '字幕', extensions: ['ass', 'ssa', 'srt', 'vtt'] }, { name: '全部', extensions: ['*'] }],
    })
    return r.canceled ? null : r.filePaths[0]
  })

  ipcMain.handle('dialog:openProject', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '打开工程', properties: ['openFile'],
      filters: [{ name: 'BiSub 工程', extensions: ['json', 'bsp', 'bsub'] }],
    })
    return r.canceled ? null : r.filePaths[0]
  })

  ipcMain.handle('dialog:saveFile', async (_e, opts) => {
    const r = await dialog.showSaveDialog(win, {
      title: (opts && opts.title) || '保存',
      defaultPath: (opts && opts.defaultPath) || undefined,
      filters: (opts && opts.filters) || [{ name: '全部', extensions: ['*'] }],
    })
    return r.canceled ? null : r.filePath
  })

  // 字体兜底：window.queryLocalFonts 只在页面可见时可用（最小化/被遮挡/锁屏会 SecurityError）
  // → 主进程读字体注册表 + 字体文件（fontkit 取 familyName 供 libass 匹配）
  {
    let _regFonts = null
    const normF = (s) => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/[()（）_\-@&]/g, '')
    const getRegFonts = () => {
      if (_regFonts) return _regFonts
      const arr = []
      for (const key of ['HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts', 'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts']) {
        try {
          const buf = execFileSync('reg', ['query', key], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
          let txt = ''
          try { txt = new TextDecoder('gbk').decode(buf) } catch (e) { txt = buf.toString('utf8') }
          for (const line of txt.split(/\r?\n/)) {
            const t = line.trim()
            const m = t.match(/^(.*?)\s+REG_[A-Z_]+\s+(.+)$/)
            if (m) arr.push({ name: m[1].replace(/\s*\((TrueType|OpenType|Type 1|TrueType Collection)\)\s*$/i, '').trim(), file: m[2].trim() })
          }
        } catch (e) { /* ignore */ }
      }
      _regFonts = arr
      return arr
    }
    ipcMain.handle('font:load', async (_e, names) => {
      const entries = getRegFonts()
      const out = []
      let fk = null
      try { fk = await import('fontkit') } catch (e) { fk = null }
      for (const name of (names || [])) {
        const n = normF(name)
        const core = n.replace(/(gbk|gb18030|gb2312|big5|win|w5|p)$/g, '')
        let cand = entries.filter((e) => normF(e.name) === n)
        if (!cand.length) cand = entries.filter((e) => normF(e.name).includes(core))
        if (!cand.length && core.length >= 3) cand = entries.filter((e) => normF(e.name).includes(core.slice(0, Math.max(2, core.length - 2))))
        const seenFiles = new Set()
        let count = 0
        for (const e of cand) {
          let fp = e.file
          if (!path.isAbsolute(fp)) fp = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', fp)
          if (seenFiles.has(fp)) continue
          seenFiles.add(fp)
          try {
            if (!fs.existsSync(fp)) continue
            const data = fs.readFileSync(fp)
            let fam = ''
            try {
              if (fk) {
                const col = fk.openSync(fp)
                const fonts = col.fonts || [col]
                const hit = fonts.find((ff) => normF(ff.fullName || '').includes(core) || normF(ff.familyName || '').includes(core)) || fonts[0]
                fam = hit.familyName || ''
              }
            } catch (err) { /* ignore */ }
            out.push({ want: name, family: fam, file: fp, data })
            count++
            if (count >= 8) break
          } catch (err) { /* ignore */ }
        }
      }
      return out
    })
  }

  ipcMain.handle('file:write', async (_e, filePath, text) => {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      const tmp = filePath + '.tmp-' + process.pid
      fs.writeFileSync(tmp, text, 'utf8')
      fs.renameSync(tmp, filePath)
      return { ok: true, path: filePath }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  })

  ipcMain.handle('file:read', async (_e, filePath) => {
    try {
      return { ok: true, text: fs.readFileSync(filePath, 'utf8') }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  })

  ipcMain.handle('core:run', async (_e, args) => {
    const r = await runCoreSidecar(args || [])
    if (r.ok === false && !r.json && r.stderr === 'sidecar exited') return await runCore(args || [])
    return r
  })

  ipcMain.handle('shell:showItem', async (_e, filePath) => {
    shell.showItemInFolder(filePath)
    return true
  })

  ipcMain.handle('app:paths', async () => ({
    userData: app.getPath('userData'),
    temp: app.getPath('temp'),
    core: CORE_DIR,
    appDir: APP_DIR,
    python: findPython(),
  }))

  ipcMain.handle('app:info', () => ({ version: appVersion(), build: appBuild(), packaged: app.isPackaged, electron: process.versions.electron }))
  ipcMain.handle('app:relaunch', () => { setTimeout(() => { app.relaunch(); app.exit(0) }, 100); return true })

  ipcMain.handle('update:check', async () => {
    try {
      const f = await loadFeed()
      if (!f || !f.data) return { ok: false, error: '找不到更新源（update feed）' }
      const d = f.data
      const cur = appVersion()
      return { ok: true, current: cur, latest: d.version, notes: d.notes || '', date: d.date || '',
        size: d.size || 0, currentBuild: appBuild(), latestBuild: parseInt(d.build || '0', 10) || 0,
        hasUpdate: isNewer(d.version, cur) || (String(d.version) === String(cur) && (parseInt(d.build || '0', 10) || 0) > appBuild()) }
    } catch (e) { return { ok: false, error: String(e) } }
  })

  ipcMain.handle('update:download', async () => {
    try {
      const f = await loadFeed()
      if (!f || !f.data) return { ok: false, error: '找不到更新源' }
      const d = f.data
      const url = resolveUpdateUrl(f.base, d.url || '')
      const zdir = path.join(app.getPath('userData'), 'updates')
      fs.mkdirSync(zdir, { recursive: true })
      const zipPath = path.join(zdir, 'BiSub-' + String(d.version).replace(/[^0-9.]/g, '') + '.zip')
      if (/^https?:/i.test(url)) {
        const res = await net.fetch(url, { bypassCustomProtocolHandlers: true })
        if (!res.ok) return { ok: false, error: 'download HTTP ' + res.status }
        fs.writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()))
      } else {
        fs.copyFileSync(url, zipPath)
      }
      if (d.sha256) {
        const h = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex')
        if (h.toLowerCase() !== String(d.sha256).toLowerCase()) return { ok: false, error: 'sha256 校验失败' }
      }
      const pend = pendingUpdateDir()
      fs.rmSync(pend, { recursive: true, force: true })
      const filesDir = path.join(pend, 'files')
      fs.mkdirSync(filesDir, { recursive: true })
      const r = spawnSync('tar', ['-xf', zipPath, '-C', filesDir])
      if (r.status !== 0) return { ok: false, error: '解压失败: ' + String(r.stderr || '') }
      fs.writeFileSync(path.join(pend, 'apply.json'), JSON.stringify({ version: d.version, notes: d.notes || '', at: Date.now() }))
      return { ok: true, version: d.version }
    } catch (e) { return { ok: false, error: String(e) } }
  })

  let appliedMeta = null
  try { appliedMeta = applyPendingUpdate() } catch (e) { console.error(e) }
  if (appliedMeta) { app.relaunch(); app.exit(0); return }
  createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
})

function runCore(args) {
  return new Promise((resolve) => {
    const py = findPython()
    const env = Object.assign({}, process.env, {
      PYTHONIOENCODING: 'utf-8',
      PYTHONPATH: CORE_DIR + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
    })
    const p = spawn(py, ['-m', 'bsub.cli', ...args], { cwd: CORE_DIR, env, windowsHide: true })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => { out += d.toString('utf8') })
    p.stderr.on('data', (d) => { err += d.toString('utf8') })
    p.on('error', (e) => resolve({ ok: false, error: String(e), stdout: out, stderr: err }))
    p.on('close', (code) => {
      let json = null
      try { json = JSON.parse(out.trim()) } catch (e) { /* not json */ }
      resolve({ ok: code === 0, code, json, stdout: out, stderr: err })
    })
  })
}

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
