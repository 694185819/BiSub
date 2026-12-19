# BiSub 双语字幕工作台

> MAW 风格的桌面字幕应用：本地语音识别 + 波形编辑 + 双语字幕（中文 + 外语）合成。

## 为什么要做

把"一个中文轨 + 一个外语轨（或只有音轨）"做成一份**双语字幕**，需求本身不复杂；
复杂的是对齐、切分、标注、修改回灌。我们在 GANGSTA 上手工踩出来的规则，这里做成软件。

## 目录

```
I:\BiSub\
├─ app\        Electron + React + TypeScript 桌面界面
├─ core\       Python 核心（媒体/ASR/对齐切分/字幕解析/模型档案）
│   ├─ bsub\   可被 CLI 与桌面 app 共用的核心库
│   └─ models\ 模型能力档案 registry.json
├─ docs\       设计与需求
└─ README.md
```

## 功能规划（当前状态）

- [x] M0 骨架：Electron 窗口、打开媒体、波形（peaks）、字幕列表、SRT/ASS 导入导出、工程保存、撤销重做
- [x] M1 本地 ASR（核心）：faster-whisper 整集转写 → 带词级时间码；界面「ASR 转写整集」
- [x] M2 选区重识别（核心 + 界面）：逐条重听 / 整段重听（按词级时间重新分配）；结果面板「采用 / 全部采用」
- [x] M2+ 播放代理：m2ts/mkv 自动 FFmpeg 流拷贝生成 MP4 代理（~23 秒/集）后在窗口内播放
- [x] M3 编辑（第一版）：波形拖字幕块边缘改起止；B 在播放头拆分、C 合并、Del 删除；行内改字；撤销重做
- [x] 双语导出：`export --format ass --secondary <副轨>` 输出 中文(68)/日文(37) 双样式 ASS（日文在前、中文在上）
- [x] M4 双语合成（核心）：`bsub merge`（CN+外语两字幕→工程）、`bsub align`（工程内副轨对齐主轨）；
      移植 GANGSTA 规则：重叠配对、1:N 切分打分、N:1 去重、OP 歌词复用、`漢字=読み`/发音标注抽取、读音注音位置
- [x] 双语导出（含标注）：`export --format ass --secondary ext-1` 输出 中文/日文/发音标注 三样式（标注带 `\pos`）
- [x] 界面：导入副字幕、双语对齐按钮；轨道下拉可切 主轨/副轨/发音标注
- [x] M2++ 重听结果：相似度百分比、只看差异筛选、颜色提示（<80% 差异 / <60% 红）
- [x] M4+ 就地回写：`bsub patch <目标.ass> --project <proj> --track ext-1 --style 日文 [--write]`
      （只改目标样式行；逐行按导入时的 `orig` 校验，文件变了就跳过；外部备份；默认 dry-run）
- [x] 校对检查（核心）：`bsub qa <proj> [--track ext-1] [--asr] [--ids ...] [--sim 0.6]`
      → 结构类（空文本/重叠/重复文字/时长<=0）+ ASR 类（未识别/与识别不符）
- [x] M5 预处理链（第一版）：`recipe` = `raw | loudnorm | denoise | loudnorm+denoise`（FFmpeg 滤镜，独立缓存）；
      界面可选；A/B 实测：干净对白上 raw 不差、loudnorm 会改变 VAD 分段，默认 raw（噪声/音乐重素材再试）
- [x] 双语双列视图：主轨/副轨并排编辑（按 start 配对），顶栏「双语双列 / 单轨视图」切换
- [x] 画面字幕叠加预览：播放/跳转时在视频底部显示 主轨（大）+ 副轨（黄小字）
- [x] overrides 回灌：改文本时自动记 `overrides {track,start,old,new}`；`bsub align` 重新对齐后自动套回
- [x] 媒体协议支持 HTTP Range（206）→ 视频可定点 seek（修了「点时间轴/点击行跳转没反应」的根因）
- [x] 波形视窗（Aegisub 式）：打开工程默认放大到第一句（约 4 倍句长，最小 4s）；点选某句 → 视窗自动对准该句；
      滚轮以鼠标位置为锚缩放（0.3s ~ 全长）；`+/-` 键、放大/缩小/全览/定位所选 按钮；缩放时时间刻度尺自适应；
      播放时视窗自动跟随；峰值 100Hz
- [x] Aegisub 式改时间：**选中一条后，在波形上左键点 = 设该句开头、右键点 = 设该句结尾**（按住可连续拖）；
      没有选中或选中多条时，点击 = 移动播放头；拖字幕块边缘仍可微调任意句
- [x] 空格播放：选中一行后直接按空格即可播放/暂停（即使焦点在文本/时间输入框、只要还没改字）；
      一旦开始改文本，空格恢复成输入空格
- [x] 空格播放限定选区：选中 1 条或多条时，空格只播到**所选结尾自动暂停**（当前在选区外会先跳到选区开头再播）；
      没有选区时自由播放；再按空格 / 点击波形可随时停
- [ ] M2+++ 时间轴修正开关（按词级时间码修起止）、"待定"标记、跨条串行提示
- [x] 绑定联动：改主轨 start/end（波形左右键、拖边缘、改时间输入框）→ bindings 里的副轨同步改；
      改副轨也反向同步主轨；旧时间相同的「发音标注」跟随；B 拆分 / C 合并时绑定的另一轨也按同比例切/并并重新绑定
- [x] 重听面板新增「按词级时间码修正起止」勾选：采用时取该条附近词级时间码的 min(s)~max(e) 修正起止（并联动副轨）
- [x] 界面「检查」按钮：调 `qa` 结构检查（空文本/重叠/重复文字/时长<=0），结果面板点击跳转所选
- [x] 界面「校对(识别)」按钮：对所选行跑 `qa --asr`，列表显示 原文/识别/相似度，可「采用」识别文本
- [x] 界面「回写原ASS」按钮：用导入字幕时记下的 `track.source`，先 dry-run 预览（改了哪几行/跳过/缺失），
      确认后 `patch --write` 自动备份 → 验收（patchui02 工程 → 预览 2 行将修改·样式 中文）
- [x] align 时把「发音标注」重新挂到最近的主轨句（时间=主轨时间，x 按词重算）——界面导入副字幕+对齐路径修复
- [x] 双行波形条：主轨 lane（上）+ 副轨 lane（下，绿色），当前轨亮色/选中句高亮
- [x] 预处理新 recipe `center`（5.1 中置声道 → pan=mono|c0=c2），界面下拉多一项「中置声道 (5.1)」
- [x] 按语言推荐：切换语言后 models 返回 `recommend`，模型下拉标注 `★推荐`
- [x] A/B 对比：`bsub compare <proj> --ids ... --recipes raw,loudnorm --track-id ext-1` → 两种预处理各识别一遍并排比较；
      界面「A/B对比」按钮（当前 recipe vs raw）。实测 e-0003/e-0004：raw 与 loudnorm 一致
- [x] Demucs 人声分离：已装 demucs 4.1.0 + torch 2.16(CPU)；`media.vocals_window(media, track, start_ms, end_ms)`
      → 截窗→demucs --two-stems vocals→16k mono（按窗口缓存）→ `relisten --recipe vocals` 用。
      实测 4.2s 窗口 29s（含模型下载）、e-0003 重听 21s → 「ちったまともに稼げよ」。
      注意：`vocals` 只支持重听窗口；整集转写用 raw/denoise/center 等。
- [x] **常驻 Python sidecar**（`core/bsub/sidecar.py` + main.cjs）：一行一条 JSON 走 stdin/stdout；
      `asr.load_model` 按进程缓存 → 首次重听 14.5s（含加载），之后 **1.3s**（模型不再重复加载）
- [x] **回写 orig 校验**：界面导入字幕时给每条记 `orig`；patch._plain 归一化省略号/空格；
      文件被外部改过的行 → 进 skipped 并显示「跳过·原文件已改 → 导入时: …」（实测：改一行后 changed 2→1, skipped 1）
- [x] **自动保存/恢复**：工程变动后 2.5s 静默写 `%APPDATA%/bisub/autosave.bsub.json`；
      顶栏出现「恢复自动保存」按钮；`file:write` 改成临时文件 + rename 原子写
- [x] **编辑手感**：↑/↓ 选上/下一句；Alt+←/→ 挪 start ±10ms（+Shift 挪 end）；Shift+滚轮 平移视窗；
      拖动边界吸附到相邻句边界 / 播放头（8px 容差），否则取整 10ms
- [x] **防重叠**：改边界（左右键/拖动/输入框/微调）时用 `clampEdge` 夹到同轨邻句范围内（start ≥ 前句 end，end ≤ 后句 start，至少 20ms）
- [x] **一键贴语音**：`bsub snap-voice <proj> --track ext-1 [--ids ...] \` → Silero VAD（faster-whisper）语音区间，按层叠/邻近贴起止
      （±700ms 内才接受，夹邻句防重叠，联动绑定/标注）；界面「贴语音」按钮（有选区=只贴选区，否则整轨）。
      实测 ep01 副轨：262 条改 224 条，0 重叠（2s）
- [x] **待定标记**：F 键 / 「待定」按钮给所选行打 `flag=pending`（再按取消）；行号前 ⚑、行背景橙色
- [x] **频谱图**：`bsub spectro <media> --start --end --cols 720 --bands 48` → 对数频率 48 带、0..99 dB 热图；
      界面「频谱视图 / 波形视图」按钮切换；缩放/平移/选句后 200ms 防抖取当前窗（离屏 canvas 缓存）；
      色带 紫蓝→橙黄；刻度尺、双 lane、播放头照旧叠在上面
- [x] M6 便携版发布：`@electron/packager` → `releases/0.01/BiSub-0.01-win-x64/`（免安装，解压即用）+ zip
- [x] **在线更新**（v0.02）：启动自动检查 → 弹窗显示新版本更新内容 → 在线下载（sha256）→ 重启自动替换文件（免安装）
- [x] 打包版本号规则：`0.01 → 0.02 → 0.03 …`（`app/package.json` 的 version），详见「版本与发布」

### 版本与发布 / 在线更新

- 版本号写 `app/package.json` 的 `version`（`0.01`、`0.02`…每次 +0.01）。
- 打包：`node tools/make-release.mjs` → `releases/<ver>/BiSub-<ver>-win-x64/`（便携文件夹）和同名 `.zip`（约 110MB）。
  内含 Electron 运行时 + `resources/app`（应用）+ `resources/core`（Python 核心）。
- 更新源 `latest.json`：`{version,date,notes,url,sha256,size}`。查找顺序：
  `BSUB_UPDATE_FEED` 环境变量 → `%APPDATA%\bisub\update-config.json` 的 `feed` → `app/../releases/latest.json`
  → exe 旁 `releases/latest.json` → exe 旁 `latest.json`。支持 http(s) URL 或本地路径（相对 url 相对 feed 所在目录）。
- 流程：启动 1.8s 后自动检查（或点顶栏版本号 `v0.01` 手动检查）→ 发现新版 → **弹窗显示更新内容/日期/大小** →
  「下载并更新」（HTTP 下载 → sha256 校验 → 解压到 `%APPDATA%\BiSub\updates\pending`）→「立即重启应用更新」→
  新进程启动时把 pending 覆盖到 `resources/app` → 自动再启动 → 生效。
- 更新包 = 只含改动的 app 文件（`resources/app` 的 zip，约 70KB），不用重下 Electron。
- 发布下一版（0.02→0.03）：改 version 并写 `releases/CHANGELOG.md` → `node tools/make-release.mjs` →
  把新的 `resources/app` 打成 `releases/update/BiSub-0.03-patch.zip` → 更新 `latest.json`（version/notes/sha256/size）→
  放到 feed 位置（exe 旁 / 服务器）。本地测试：`python -m http.server 8765 --directory I:\BiSub\releases`，
  设 `BSUB_UPDATE_FEED=http://127.0.0.1:8765/latest.json`。

### 双语合并验证（2026-12-19）

用原始素材（中文原稿 + 日文 OCR 源）跑 `bsub merge`，与 GANGSTA 手工精修后的成品对比：

| 集 | 日文行 | 时间能对上 | 文本一致 | 说明 |
|---|---|---|---|---|
| 01 | 262 | 261 | 242（92.7%） | 差异 = 手工修过的行（另有 +0.10s 人工整体平移）；标注 24/24 一致 |
| 02 | 299 | 297 | 283（95.3%） | 差异 = 手工修过的 14 行；标注 27/28 一致 |

> 结论：规则可复现手工成品；人工修正过的行自动合并不会自带，仍需“覆盖/回灌”机制（下一轮做）。

### 模型档案实测（2026-12-19）

| 模型 | 状态 | 结论 |
|---|---|---|
| `large-v3`（faster-whisper） | ready | GPU 正常；词级时间码；热词可用 |
| `mobiuslabsgmbh/faster-whisper-large-v3-turbo` | ready | GPU 正常、更快；18s 样本结果接近 large-v3 |
| `kotoba-tech/kotoba-whisper-v2.0-faster` | experimental | 本机缓存版本：VAD+词级时间戳下崩溃；最小参数输出乱码 → 暂不可用 |
| `flyfront/anime-whisper-faster` | experimental | 本机缓存版本：CUDA 崩溃；CPU 最小参数无输出 → 暂不可用 |
| Qwen3-ASR / SenseVoice / Paraformer / FireRed / MOSS | planned | 待接入 |

> 模型档案在 `core/models/registry.json`，界面下拉与推荐都读它。

### 开发/调试参数

```powershell
electron . --open <media>          # 启动时打开媒体
electron . --sub <srt|ass>         # 启动时导入字幕
electron . --project <*.bsub.json> # 启动时打开工程
electron . --shot <png> --shot-delay 9000   # 自动截图后退出（窗口缩略图方式，含被遮挡窗口）
electron . --project <p.json> --bilingual 1 --seek 95000   # 打开即双语双列 + 跳到 95s（演示/截图用）
electron . --project <p.json> --selftest 1 # 自动输入自测（选行→空格→左/右键设起止→滚轮），日志在 stdout
```

## 运行（开发）

环境：Windows + Python 3.12（已装 `faster-whisper` + `nvidia-cublas-cu12/nvidia-cudnn-cu12`）、Node 24 + pnpm、FFmpeg/ffprobe 在 PATH。

```powershell
# 1) 依赖（已装可跳过）
cd I:\BiSub\app
pnpm install
pnpm build
# 2) 启动桌面窗口（注意：本机需先清掉 ELECTRON_RUN_AS_NODE 环境变量）
$env:ELECTRON_RUN_AS_NODE = $null
.\node_modules\electron\dist\electron.exe .
```

核心 CLI（可用 PYTHONPATH=I:\BiSub\core 直接调）：

```powershell
python -m bsub.cli models --lang ja
python -m bsub.cli probe  <media>
python -m bsub.cli transcribe <media> --lang ja --model large-v3 --out out.bsub.json
python -m bsub.cli relisten proj.bsub.json --ids m-0001,m-0002 --mode range --lang ja
```

可选：`BSUB_CACHE` 指定缓存目录，`BSUB_FFMPEG`/`BSUB_FFPROBE` 指定 ffmpeg 路径，`BSUB_PYTHON` 指定核心 Python。

## 技术栈

- 界面：Electron + React 18 + TypeScript + Vite；波形 canvas；虚拟列表
- 核心：Python 3.12（faster-whisper、FFmpeg、numpy）
- 协议：工程 JSON（毫秒整数）、导出 SRT / ASS

详见 [docs/DESIGN.md](docs/DESIGN.md)。

### 相似项目调研（2026-12-19）

- [Subtitle Edit](https://github.com/subtitleedit/subtitleedit)：波形/频谱、多引擎 STT、Netflix 风格质量检查（CPS、行长）→ 借鉴给「检查」加 **CPS 阅读速度** 提示
- [ffsubsync](https://github.com/smacke/ffsubsync) / [alass](https://github.com/kaegi/alass)：VAD/字幕交叉相关找整体偏移、分段对齐 → 借鉴做「整体对轴」
- [stable-ts](https://github.com/jianfch/stable-ts) / [sub-align](https://pypi.org/project/sub-align/0.2.0/) / [aeneas](https://github.com/readbeyond/aeneas)：forced alignment（已知文本 → 词级时间）→ 对应我们已有的「按词级时间码修正起止」+「贴语音」
- 模型参考：kotoba-whisper、anime-whisper（本机实测异常，档案标 experimental）

### v0.04 / v0.05 追加

- v0.04：整体对轴（VAD 重叠打分，预览后应用）；检查加 CPS；参考 ffsubsync/alass/Subtitle Edit/stable-ts 等
- v0.05：检查规则扩展（单行过长 >25 字 / 时长过短 <0.5s / 时长过长 >7s / 阅读速度 >20 字/秒；CLI 阈值可调）；
  查找替换（Ctrl+H / 「替换」按钮，支持正则，全部替换当前轨）

## GitHub 发布 / 下载

- 仓库：https://github.com/694185819/BiSub
- 最新发布（v0.11 build 2）：https://github.com/694185819/BiSub/releases/latest
- 完整包 zip：https://github.com/694185819/BiSub/releases/download/v0.11-build2/BiSub-0.11-win-x64.zip
- 在线更新 feed：https://github.com/694185819/BiSub/releases/latest/download/latest.json
- 把 feed 写进 `%APPDATA%\bisub\update-config.json`：`{"feed":"https://github.com/694185819/BiSub/releases/latest/download/latest.json"}`
