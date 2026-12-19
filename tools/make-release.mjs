// Build a portable release:  node tools/make-release.mjs
// Output: releases/<version>/BiSub-<version>-win-x64/  and  releases/<version>/BiSub-<version>-win-x64.zip
import { packager } from '../app/node_modules/@electron/packager/dist/index.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const OUT = path.join(ROOT, 'releases')

const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'))
const version = pkg.version
const nodeExe = process.execPath
const zip = process.argv.includes('--no-zip') ? false : true

console.log('[release] version', version)
// 1) build renderer
execFileSync(nodeExe, [path.join(APP, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], { cwd: APP, stdio: 'inherit' })

// 2) package portable folder (no installer)
const outRoot = path.join(OUT, version)
const res = await packager({
  dir: APP,
  out: outRoot,
  name: 'BiSub',
  platform: 'win32',
  arch: 'x64',
  overwrite: true,
  asar: false,
  prune: false,
  ignore: [/^\/node_modules(\/|$)/, /^\/src(\/|$)/, /^\/.*\.log$/, /^\/selftest/, /^\/tsconfig\.json$/,
           /^\/pnpm-lock\.yaml$/, /^\/vite\.config\.ts$/, /^\/pnpm-workspace\.yaml$/],
  extraResource: [path.join(ROOT, 'core')],
})
let dir = res[0]
const finalDir = path.join(outRoot, `BiSub-${version}-win-x64`)
try { fs.rmSync(finalDir, { recursive: true, force: true }) } catch (e) { /* ignore */ }
fs.renameSync(dir, finalDir)
console.log('[release] folder', finalDir)

// changelog copy next to the release
const changelog = path.join(OUT, 'CHANGELOG.md')
if (fs.existsSync(changelog)) fs.copyFileSync(changelog, path.join(outRoot, 'CHANGELOG.md'))

if (zip) {
  const zipPath = path.join(outRoot, `BiSub-${version}-win-x64.zip`)
  try { fs.rmSync(zipPath, { force: true }) } catch (e) { /* ignore */ }
  execFileSync('powershell', ['-NoProfile', '-Command',
    `Compress-Archive -Path "${finalDir}" -DestinationPath "${zipPath}" -Force`], { stdio: 'inherit' })
  console.log('[release] zip', zipPath, Math.round(fs.statSync(zipPath).size / 1048576) + 'MB')
}
console.log('[release] done')
