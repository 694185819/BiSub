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
- [x] M2 选区重识别（核心 + 基本界面）：逐条重听 / 整段重听（按词级时间重新分配）；结果面板「采用 / 全部采用」
- [ ] M2+ 重听结果差异高亮、时间轴修正开关、"待定"标记、跨条串行提示
- [ ] M3 编辑体验：中缝拖动、拆分/合并、多行波形、双语双列与绑定
- [ ] M4 双语合成：中文 + 外语对齐/切分/标注抽取、就地回写、overrides 回灌
- [ ] M5 模型档案 + 预处理链：人声分离/降噪/响度、按语言推荐、A/B 对比、本机校准
- [ ] M6 打包：electron-builder 出安装包；Python/FFmpeg/模型按需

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
