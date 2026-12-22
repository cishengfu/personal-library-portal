# Personal Library Portal · 个人图书馆门户

> **零第三方 npm 依赖、严格只读原档、支持离线单文件灾备与全便携随身运行的本地全媒体个人图书馆门户**
>
> *Zero-dependency, read-only local multimedia library portal for Windows — featuring curated bookshelves, five dedicated media studios, offline single-file HTML snapshots, and optional portable runtime support.*

[![Version](https://img.shields.io/badge/version-3.3.0-8E3A2B?style=flat-square)](#)
[![Runtime](https://img.shields.io/badge/Node.js-22.5%2B%20%7C%2024%20LTS-339933?style=flat-square)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-2B6251?style=flat-square)](#设计哲学与架构铁律)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D6?style=flat-square)](#快速开始)
[![License](https://img.shields.io/badge/license-MIT-4A5568?style=flat-square)](./LICENSE)

---

## 目录

- [项目定位与设计哲学](#项目定位与设计哲学)
- [核心能力矩阵](#核心能力矩阵)
- [快速开始](#快速开始)
- [可选全离线便携运行库与原生启动壳](#可选全离线便携运行库与原生启动壳)
- [安全与隐私架构](#安全与隐私架构)
- [自动化测试](#自动化测试)
- [目录结构概览](#目录结构概览)
- [开源协议](#开源协议)

---

## 项目定位与设计哲学

当你把电子书、漫画原档、无损音乐与实体专辑附带资料、画师插画集、动态壁纸、摄影相册与高清影视分门别类地存放在一块或多块大容量移动硬盘中时，传统资源管理器往往面临跨盘检索困难、目录层级冗长、缺乏阅读进度记忆、以及异机即插即用工具链缺失等痛点。

**Personal Library Portal** 以轻量、克制、长期抗腐烂为目标，坚守六大架构铁律：

1. **零第三方 npm 依赖**：后端与构建工具链 100% 基于 Node.js 原生内置模块（`node:http`、`node:sqlite`、`node:crypto`、`node:zlib`、`node:fs` 等）编写，无 `node_modules`，无外部供应链风险；前端单页模板无需构建打包，唯一内嵌第三方引擎为本地离线部署的 Mozilla PDF.js（`vendor/pdfjs/`）。
2. **馆藏原档严格只读**：全馆扫描、缩略图缓存、元数据刮削、ZIP/EPUB 零落盘解压、RAW 预览图提取与画册 TIFF 转码均**绝不修改、重命名、覆盖或删除**原始馆藏文件；所有派生索引、封面缓存与用户标注均隔离存放在门户目录内。
3. **五重本机安全与隐私门禁**：默认仅监听 `127.0.0.1` 回环地址，具备同源与会话口令校验、媒体流防护、路径越界与可执行文件拦截、外部播放器 SHA-256 防篡改校验，以及可选分级私密区内存隔离。
4. **双栖主从 + 异机零留痕双模运行**：
   - **日常本机模式（双栖主从）**：可将程序与数据库同步部署至本机 SSD（默认 `%LOCALAPPDATA%\PersonalLibraryPortal`），让常驻服务对移动硬盘保持零句柄占用（随时安全弹出），并通过 SQLite 事务级 LWW（Last-Write-Wins）无损双向合并笔记与进度。
   - **异机随身零留痕模式**：支持直接在移动硬盘原地运行（`--portable-home --portable-browser --auto-exit`），配合可选盘内便携运行时与双便携浏览器，关闭窗口即退出且不在宿主机遗留常驻数据。
   - **动态硬盘身份证（`.library-disk.json`）**：跨电脑自动识别盘符变化，摆脱盘符硬编码。
5. **纯离线单文件 HTML 灾备快照**：通过 `scripts/build-portal.mjs` 将目录索引与简介以 Gzip Level 9 压缩并内联至单文件 `3.个人图书馆（纯离线备用版）.html`，内置 `12 MiB` 硬体积预算护栏与封面自动平衡降质；即使在没有 Node.js 的电脑上双击打开，仍可离线检索全馆目录、翻阅封面与浏览兜底树形清单。
6. **高信息密度与去装饰化美学**：克制、护眼的书房视觉系统，兼容 7 套明暗色板 × 3 档版宽 × 2 档字形 × 6 档全分辨率响应，拒绝花哨渐变与干扰动效，所有微动效均尊重 `prefers-reduced-motion`。

---

## 核心能力矩阵

### 1. 全局工作区骨架与策展书房首页

- **4 层策展书房首页**：
  1. **继续阅读 / 听歌 Hero**：自动聚合当前正在播放的音轨与最近在看/打开的非分级条目，无历史时自动退化为书房概览与工作台快启区；空库新用户则呈现 3 步配置引导卡。
  2. **精选馆藏橱窗**：1 行紧凑 KPI 速览条 + 可横向平滑滚动的视觉书架（星标作品、漫画封面与五大工作台直达入口）。
  3. **多门类书架视觉网格**：清晰区分专业工作台、封面墙与树状档案，展示条目计数与容量占比微轨。
  4. **紧凑存储盘在线状态条**：沉淀在首页底部，实时展示各馆藏盘在线/离线状态、容量进度条、离线盘显隐切换与「纳管新盘」入口。
- **双态可折叠侧栏**：支持 `248px` 展开态与 `64px` 图标轨折叠态自由切换（顶栏按钮或快捷键 `[`，自动持久化且首屏零闪烁）；按媒介逻辑分组，窄屏自动切为侧滑抽屉。
- **极简 `54px` 顶栏 + 原生 `<dialog>` `Ctrl+K` 全局命令面板**：
  - `/` 快速聚焦全馆搜索，`Ctrl+K` 呼出全站命令面板；
  - 支持三态交互：空输入快速接续、关键词全馆高亮检索、`>` 命令模式一键切换色板/版宽/字形/折叠侧栏/刷新索引/纳管新盘；
  - 全站弹窗与阅读器统一接入 `overlayHistoryStack`，支持 `Esc` 与鼠标侧键逐层返回。

### 2. 五大专业工作台与漫画/画册阅读器

音乐实体画册独立记忆六项设置。首次打开默认右开双页、封面单页、保留跨页宽图、适应高度、自动隐栏。缺少某一项时使用画册默认值，已保存的画册设置继续生效。

| 工作台 / 模块 | 核心特性 |
|---|---|
| **文学工作台与网页小说阅读器**<br>*(Books Studio)* | 3:4 精装书封与多卷系列叠层折叠、单行「继续阅读」接续栏；内置 TXT 多编码自动探测（UTF-8 / UTF-16 / GB18030 / Big5）与流式分章、EPUB 安全 XSS 净化与插图灯箱、双向卷轴无缝连读与仿真翻页；**4 页签紧凑排版工坊**（外观主题 / 版式排版 / 文本净化 / 语音听书 + 睡眠定时）、9 套护眼纸张主题、本地字体流式加载、拖拽/贴链换封（含魔数与 SSRF 校验）。 |
| **漫画封面墙与实体画册 RTL 阅读器**<br>*(Manga & Booklet Reader)* | 原画封面墙、简介展示、进度微轨与快捷阅读直达；内置零落盘流式阅读器（支持 `.zip` / `.cbz` / 散图 / 离线 PDF.js 分片渲染、ZIP64 与防压缩炸弹熔断）；单页 / 双页 / 宽图自动拆单页、悬浮自动隐栏 HUD（`H` 键或边缘热区唤出，栏常驻偏好持久化）、**日漫右开 RTL 进度条同步从右向左推进**；实体专辑画册采用独立偏好记忆（首次默认双页展开且不劈跨页宽图，不污染漫画偏好），支持随时切换外部 `NeeView`。 |
| **音乐工作台、悬浮 Dock 与双语歌词**<br>*(Music Studio)* | 1:1 唱片封套配纯 CSS 黑胶露边动效；纯 Node.js 解析 FLAC / MP3 / OGG / WAV / ALAC 等元数据、Hi-Res 规格徽标与去重封面缓存；HTTP 206 Range 无损网页直听、桌面居中悬浮磨砂圆角音频 Dock、沉浸式双语 `.lrc` 羽化歌词舞台、曲目星标/评分/标签；原生支持实体专辑 `_附带资料\` 规范（扫描画册网页直看含 `.tif`/`.tiff` 自动转码高清缓存、附赠 DVD/蓝光 `.iso` 自动识别盘型并免弹窗直调 `mpv.net`、附带说明文档弹窗渲染）。 |
| **画廊（含画集专馆与动态壁纸）与照片时间卷**<br>*(Gallery & Photos Studio)* | **画廊与画集专馆**：2 层紧凑筛选顶栏 + **网格 / 多列平衡零重排瀑布流**无缝切换 + 底部哨兵静默滚动增量加载 + 视觉艺术与动态壁纸二级筛条外露 + 折叠高级筛选抽屉与可逐项清除的激活筛选芯片 + Wallpaper Engine 动态壁纸展区（实景视频 206 流与隔离 Web 沙盒试玩）。**画集与设定集专馆**全面支持 `config.gallery.metadataRelDir` 外置元数据与预热封面仓储（拔盘离线依然亮图、`auxFolderNames` 全链路防误扫、LWW 双向同步与 `manualLocked` 防覆盖）；Schema `2.4.0` 剥离内嵌页列表大幅瘦身索引，改由按需读页流式翻阅（兼顾流式 ZIP、多层文件夹与内嵌 PDF 设定集），提供大厅精选预览、专馆首屏 `48 + 36` 无限流分页墙、7 维动态筛选（分类/年份/语言/出版社/画风题材/红心/元数据状态）+ 6 档排序、画集详情档案弹窗（ISBN 一键复制、主创/关联作品/出版社快速反查、手动编辑资料并原地刷新、侧键/ESC 逐层退栈）、翻阅顶栏可折展简介条，以及纯离线单文件快照 Gzip 轻元数据 O(1) 检索与展开简介。<br>**照片**：相纸装帧相册墙、时代卷分组与时间流平铺、纯 Node.js EXIF（拍摄时间/相机型号/方向）解析、RAW（NEF / DNG 等）内嵌高清 JPEG 提取、`ffmpeg` 实拍视频抽帧、桌面宽屏右侧 Immich 风格极细刻度时间卷/年份快速导航轨与暗房磨砂灯箱。 |
| **影视工作台与私人影视厅**<br>*(Videos Studio)* | **双画幅高清封面墙**：按 2:3 竖版海报（电影/剧集/动漫）与 16:9 横版封面（演出/技术/收藏视频）分画幅展示，支持 3 级 UP 主/合集树筛选、静默增量加载、离线拔盘封面/氛围图/头像全亮图；支持通过 `config.video.metadataRelDir` 将封面、演员/声优头像与元数据外置至移动主盘并自动双向同步至本机镜像，主索引稀疏防膨胀确保离线快照稳控 `<12 MiB`。<br>**私人影视厅三层详情抽屉**：宽屏 `fanart` 氛围头图（海报高斯模糊柔光兜底）与斜体 `tagline`、自动 `ffprobe` 硬件规格徽章（`4K UHD` / `HEVC` / `HDR10` / `杜比视界` / `TrueHD Atmos 7.1` / `BDMV 原盘` / `60fps` / `外挂 ASS` / `含弹幕`）、精炼中文类型与多源评分（标出处与人数）、白名单原站外链、紧凑追番进度/收藏/评分与空白观后感默认折叠、电影/动漫/B 站分区专属信息、横滑演职员/声优头像条（点击全馆反查筛选）、分集版本与外挂字幕语言标签、底部纯本地相似推荐无缝切换；内置 HTTP 206 页内轻预览灯箱、`mpv.net` 信任链直播与网页换封/智能抽帧。 |

### 3. 外观系统、容错体验与分级私密区

- **7 套护眼明暗色板**：
  - 浅色：`artsee-mist`（素宣柔灰 · 默认）、`gallery-crisp`（画册清白）、`warm-parchment`（暖棕古纸）、`celadon-tea`（青瓷豆绿）
  - 深色：`dark-study`（暗夜书房）、`dark-slate`（深邃石墨）、`dark-forest`（静夜松墨）
- **版式与响应**：3 档内容版宽（`cozy` / `balanced` / `wide`）× 2 档标题字形（`sans` / `serif`）× 6 档视口断点（`>=1920px` 至 `360px` 窄屏零横向溢出）；异步视图统一配备 **300ms 延迟防闪烁骨架屏** 与一致的空态/错误态兜底卡。
- **分级私密区（`matureVault`，默认关闭）**：按需配置后通过独立密码派生校验解锁，仅在当前服务内存会话中可见与阅览，一键上锁立即清空内存态；常规目录索引、离线单文件 HTML 快照、`user_marks` 与 `localStorage` 均保持绝对零写入。

---

## 快速开始

### 环境要求

- **操作系统**：Windows 10 / 11（64 位）
- **运行环境**：Node.js **`v22.5+`**（推荐 **`v24.x` LTS**，需内置 `node:sqlite` 模块）；若按下一节配备盘内便携版 `runtime\node\node.exe`，宿主机无需安装任何软件。
- **可选增强工具**：`ffmpeg` / `ffprobe`（用于实拍视频封面抽帧与画册 TIFF 转码）、`mpv.net` / `NeeView` / `foobar2000`（外部专业播放器联动）。

### 5 步上手

1. **获取代码**

   ```powershell
   git clone https://github.com/cishengfu/personal-library-portal.git
   cd personal-library-portal
   ```

2. **创建本机配置文件**

   将脱敏模板 `config.example.json` 复制为 `config.json`（`config.json` 已被 `.gitignore` 严格忽略，不会进入版本控制）：

   ```powershell
   Copy-Item .\config.example.json .\config.json
   ```

3. **配置你的馆藏盘符与分类目录**

   打开 `config.json`，按你的实际硬盘目录修改 `drives` 与 `categories`：
   - 示例模板默认使用 `Z:\` 占位盘符防止盲目复制误扫真实磁盘，请将其改为你的实际盘符（例如 `D:\` 或 `E:\`）；
   - 单机初次体验时，`libraryId` 与 `drives[].volumeSerial` 可保持为空字符串 `""`，门户会自动以单机模式放行扫描与启动；后续如需跨盘跨机严格配对同步，可通过界面「纳管新盘」或写入盘符身份证 `.library-disk.json` 启用配对校验；
   - 可在 `privacy.excludeNames` / `excludeNamePatterns` 中添加不希望进入门户索引的目录或关键词。

4. **执行首次全馆扫描与离线单文件快照构建**

   ```powershell
   node scripts/scan.mjs
   node scripts/build-portal.mjs
   ```

   执行后会在 `data/` 下生成 `library.db`、`library-index.json` 等索引，并在根目录产出纯离线单文件快照 `3.个人图书馆（纯离线备用版）.html` 与纯文本目录备份 `4.全馆目录清单.md`。

5. **启动本地服务并打开浏览器**

   ```powershell
   node scripts/server.mjs --open
   ```

   服务默认监听 `http://127.0.0.1:18420`。若跳过第 4 步直接运行 `node scripts/server.mjs`，首次启动时服务也会自动检测并补跑初次扫描与快照构建。

### 常用运维命令

| 场景 | 命令 |
|---|---|
| 增量刷新目录、专项索引与离线快照 | `node scripts/maintenance.mjs`（全量重扫加 `--full`） |
| 影视元数据、氛围图、演职员头像与 `ffprobe` 规格增量富化 | `node scripts/scrape-video-meta.mjs --enrich`（支持 `--enrich-nfo` / `--enrich-bangumi` / `--enrich-avatars` / `--enrich-bili` / `--enrich-ffprobe` 分通道按指纹断点续跑） |
| 仅重编纯离线单文件 HTML 快照 | `node scripts/build-portal.mjs` |
| 异机零留痕全便携启动（关窗自动退出） | `node scripts/server.mjs --open --auto-exit --portable-home --portable-browser` |
| 命令行常规启动（优先盘内便携 Node） | `scripts\launch.bat` |
| 查看双栖同步状态 | `node scripts/sync-home.mjs --status` |

---

## 可选全离线便携运行库与原生启动壳

如果你希望把整套门户连同运行环境装入移动硬盘，实现「插到任意断网、未装 Node.js 与播放器的 Windows 电脑即开即用」，可按以下约定准备可选 `runtime/` 目录（`runtime/` 与 `*.exe` 已被 `.gitignore` 屏蔽，请自行从各软件官方渠道下载绿色便携版放入）。

### 1. `runtime/` 推荐目录结构

```text
<portal-root>/
└─ runtime/
   ├─ node/                  # 便携版 Node.js 24.x (node.exe)
   ├─ ffmpeg/                # 便携版 ffmpeg.exe + ffprobe.exe（视频抽帧 / 画册 TIFF 转码）
   ├─ 7z/                    # 便携版 7z.exe + 7z.dll（防误删自愈解压引擎）
   ├─ mpvnet/                # 可选：便携版 mpv.net (mpvnet.exe + portable_config/)
   ├─ neeview/               # 可选：便携版 NeeView (NeeView.exe + Profile/)
   ├─ foobar2000/            # 可选：便携版 foobar2000 (foobar2000.exe + portable_mode_enabled)
   ├─ browsers/
   │  ├─ primary/            # 可选：主力便携 Chromium (chrome.exe + profile-primary/)
   │  └─ backup/             # 可选：兜底便携 Chrome (chrome.exe + profile-backup/)
   ├─ _archives/             # 防杀毒误删冷备压缩包（node.7z / ffmpeg.7z / 7z.7z / mpvnet.7z / neeview.7z / foobar2000.7z / browser-primary-*.zip / browser-backup-*.zip / launchers.7z）
   └─ manifest.json          # 由 restore-runtime.mjs 生成的全组件 SHA-256 校验清单
```

- **双便携浏览器三级故障转移**：当以 `--portable-browser` 启动时，门户按 `runtime\browsers\primary\chrome.exe`（App 独立窗口 + 盘内 Profile）→ `runtime\browsers\backup\chrome.exe` → 系统默认浏览器的顺序自动回退；亦可通过 `--backup-browser` 或 `--system-browser` 手动指定。
- **相对路径去盘符硬编码**：`config.json` 中的 `players.*.candidates` 支持直接填写 `runtime\mpvnet\mpvnet.exe` 等相对路径，门户会根据当前运行根目录与在线主盘位置自动解析并优先调度盘内便携版。

应用版本为 3.3.0，健康检查的兼容协议版本仍为 2.1.0。新版便携启动会等待页面建立会话，启动失败或等待超时会尝试下一项。

### 2. 运行库完整性校验与防杀毒误删自愈

异机环境偶发杀毒软件误隔离便携 `.exe` 时，可使用内置工具基于 SHA-256 体检并从 `runtime\_archives\` 一键还原：

```powershell
# 1. 首次准备完 runtime/ 后生成 SHA-256 校验清单
node scripts/restore-runtime.mjs --generate-manifest

# 2. 日常体检全部 9 项组件完整性（正常退出码 0，程序异常为 2，仅冷备异常为 3）
node scripts/restore-runtime.mjs --check

# 3. 自动解压还原缺失或损坏的组件（也可直接双击根目录 5.【运行库自检与防误删还原】.bat）
node scripts/restore-runtime.mjs --restore
```

还原前请退出相关程序。工具会先验证冷备和临时解压结果，再替换组件。旧清单若没有附属文件摘要，部分文件只能检查是否存在。还原成功后先试用新版，再决定是否清理保留的旧版副本。

### 3. 本地编译无快捷方式箭头原生启动壳（`.exe`）

仓库内置纯透明 C# 源码 `scripts/portal-launcher.cs` 与 3 枚多尺寸像素方块图标（`data/library-seal.ico`、`data/portable-seal.ico`、`data/refresh-seal.ico`）。无需安装 Visual Studio，直接调用 Windows 系统自带的 `.NET Framework 4.x csc.exe` 即可一键编译 3 枚零黑框、动态识别盘符的根目录 `.exe` 启动壳：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-launchers.ps1
```

编译产物位于门户根目录：
- `1.【点我打开】个人图书馆（完整版）.exe`（日常双栖 SSD 常驻启动，异机自动降级零留痕）
- `1.5.【异机随身零留痕】个人图书馆（全便携版）.exe`（纯移动硬盘原地零留痕启动）
- `2.一键刷新目录与本机快照.exe`（调用 `scripts/refresh.bat` 执行索引与快照刷新）

---

## 安全与隐私架构

本门户虽定位为本机桌面级个人工具，但仍按浏览器威胁模型落地了完整纵深防御：

| 防线 | 核心实现机制 |
|---|---|
| **1. 仅监听本机回环** | HTTP 服务强制绑定 `127.0.0.1`，不向局域网或公网暴露端口。 |
| **2. 跨站请求与口令门禁** | 敏感读写/检索接口强制校验 `Host`、`Origin`、`Sec-Fetch-Site` 与恒定时间比对 `X-Portal-Token`；首次加载通过同源 `POST /api/catalog`（`X-Portal-App: catalog`）下发会话口令。 |
| **3. 媒体流与沙盒隔离** | 图片/音频/视频/PDF 流校验同源 `Origin`/`Referer` 或会话口令，并附加 `Cross-Origin-Resource-Policy: same-origin` 与 `X-Content-Type-Options: nosniff`；EPUB 正文与动态壁纸 Web 预览运行在独立净化/受限沙盒策略下。 |
| **4. 路径边界、隐私黑名单与执行阻断** | 所有文件访问均做 `realpath` 归一化、盘符白名单归属核验与防 `..` 穿越；命中 `privacy` 黑名单的文件与目录在扫描、实时浏览与接口层全链路拦截；严格禁止经由网页打开 `.exe` / `.bat` / `.cmd` / `.ps1` / `.vbs` 等可执行文件；ZIP 读取内置单页体积与解压比双重炸弹熔断；网页远程换封强制私有/回环 IP SSRF 拦截与文件头魔数校验。 |
| **5. 外部播放器防篡改校验** | 首次或播放器二进制变更时校验 `.exe` 的 SHA-256；哈希变更会触发 `409 PLAYER_HASH_MISMATCH`，需经前端两阶段显式确认后才落盘信任；外部参数一律通过 `execFile`/`spawn` 数组传递，杜绝 Shell 命令注入。 |
| **6. 分级私密区零泄露隔离** | `matureVault` 目录仅在用户输入正确口令解锁后的服务端内存中响应；全馆常规索引、离线单文件 HTML、`4.全馆目录清单.md`、常规阅读历史与 `localStorage` 均绝对不记录任何私密条目信息。 |
| **7. 双端同步防降级与三方基线** | `scripts/sync-home.mjs` 采用跨目录互斥锁、配置三方共同基线哈希（防旧配置静默放宽隐私黑名单或篡改主盘绑定）与 SQLite 事务级 LWW 合并。 |

---

## 自动化测试

项目全部自动化测试基于 Node.js 原生 `node:test` 运行，零第三方测试框架依赖。在仓库根目录执行以下命令即可运行全部 9 套脱敏自动化测试套件：

```powershell
node --test `
  scripts/portal.test.mjs `
  scripts/v21.test.mjs `
  scripts/books.test.mjs `
  scripts/music.test.mjs `
  scripts/gallery.test.mjs `
  scripts/photos.test.mjs `
  scripts/videos.test.mjs `
  scripts/scrape-video-meta.test.mjs `
  scripts/runtime.test.mjs
```

> 说明：在全新克隆、尚未生成个人 `config.json` 与 `data/library-index.json` 的纯净仓库环境中，依赖实盘已生成索引的个别检查项会自动优雅跳过，其余核心引擎、安全门禁、前端模板 VM 契约与便携底座断言均 100% 实跑通过。

---

## 目录结构概览

```text
personal-library-portal/
├─ README.md                            # 项目开源说明文档（本文件）
├─ LICENSE                              # MIT 开源协议
├─ .gitignore                           # 严格屏蔽个人配置、数据库、索引、运行库与离线快照
├─ config.example.json                  # 100% 脱敏的通用配置模板（复制为 config.json 使用）
├─ 5.【运行库自检与防误删还原】.bat        # 可选便携运行库自检与一键自愈入口
├─ data/
│  ├─ library-seal.ico                  # 主门户多尺寸像素书架图标
│  ├─ portable-seal.ico                 # 全便携模式多尺寸像素传送门图标
│  └─ refresh-seal.ico                  # 一键刷新多尺寸像素末影箱图标
├─ template/
│  ├─ portal.html                       # 门户单页应用模板（4 层首页、双态侧栏、Ctrl+K、五大工作台、阅读器与私人影视厅）
│  └─ pdf-viewer.html                   # 独立离线 PDF 分片阅览器模板
├─ vendor/
│  └─ pdfjs/                            # 本地离线部署的 Mozilla PDF.js 引擎与 CJK 字体映射
└─ scripts/
   ├─ server.mjs                        # 本地回环 HTTP 服务、五重安全门禁与全量 API
   ├─ scan.mjs                          # 全馆多策略扫描引擎与伴随文件归并
   ├─ build-portal.mjs                  # Gzip Level 9 单文件离线 HTML 构建器（12 MiB 硬预算）
   ├─ projection.mjs                    # SQLite 投影导出索引、Markdown 清单与发布指纹
   ├─ maintenance.mjs                   # 一键刷新编排（同步 → 扫描 → 专项索引 → 快照发布）
   ├─ db.mjs                            # node:sqlite 主数据库封装与 LWW 双向合并
   ├─ guard.mjs                         # 跨端互斥锁、三方配置基线与隐私策略校验
   ├─ sync-home.mjs                     # 本机 SSD 主场与移动主盘双栖同步器
   ├─ disk-id.mjs                       # 动态硬盘身份证 (.library-disk.json) 与盘符解析
   ├─ vault.mjs                         # 可选分级私密区口令校验与内存会话隔离
   ├─ books.mjs                         # 文学工作台、TXT/EPUB 阅读与净化引擎
   ├─ music.mjs                         # 音乐工作台、无损元数据、双语歌词与实体附带资料引擎
   ├─ gallery.mjs                       # 画廊、画集外置元数据/封面仓储、按需 ZIP 读页与动态壁纸引擎
   ├─ photos.mjs                        # 照片工作台、EXIF/RAW 提取与视频抽帧引擎
   ├─ videos.mjs                        # 影视工作台、NFO/ffprobe 硬件规格解析、外置仓储与本地推荐引擎
   ├─ zip-reader.mjs                    # 零落盘 ZIP/ZIP64 解析与防炸弹引擎
   ├─ lib-utils.mjs                     # Win32 自然序、原子写入、隐私路径与编码探测公共原语
   ├─ runtime-paths.mjs                 # 相对路径动态解析与双便携浏览器调度
   ├─ restore-runtime.mjs               # 便携运行库 SHA-256 清单生成、体检与解压还原
   ├─ we-capture.mjs                    # Wallpaper Engine 纯 ASCII 桥接与实景预览录制
   ├─ scrape-book-meta.mjs              # 文学外置书封与简介刮削命令行工具
   ├─ scrape-video-meta.mjs             # 影视封面、氛围图、演职员头像与四通道增量富化工具
   ├─ win-helper.ps1                    # 常驻 Win32 资源管理器精准定位与窗口置前护航
   ├─ portal-launcher.cs                # 无箭头原生启动壳 C# 源码
   ├─ build-launchers.ps1               # 调用系统 csc.exe 编译三枚原生启动壳
   ├─ launch.bat / launch-silent.vbs / refresh.bat  # Windows 启动与刷新脚本
   └─ *.test.mjs                        # 9 套原生 node:test 自动化测试套件
```

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源发布。第三方内嵌组件 Mozilla PDF.js（`vendor/pdfjs/`）遵循其自带许可协议（见 `vendor/pdfjs/LICENSE`）。
