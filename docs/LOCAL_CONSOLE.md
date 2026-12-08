# Paper Radar 本机控制台使用手册

本机控制台是一个默认仅监听 `127.0.0.1:8765` 的本地 Web 应用，支持 **macOS / Windows / Ubuntu**。它可以纯本地独立运行（不依赖 GitHub Actions、`gh` 或飞书），也可以配合 GitHub 云端定时推送使用。

## 前置条件

| 依赖 | 必需程度 | 说明 |
|---|---|---|
| Python 3.12+ | 必需 | 运行雷达核心与本地控制台服务 |
| Git | 推荐 | 用于克隆仓库以及与 GitHub 同步数据；下载 ZIP 压缩包也可纯本地运行 |
| GitHub CLI (`gh`) | 可选 | 仅在控制台内控制 GitHub Actions、同步 Secrets 或绑定仓库账号时需要 |
| Zotero 7 / 8 | 可选 | 用于本机集合去重、兴趣种子映射与导出 RIS |
| Node.js + `nature-downloader` | 可选 | 仅作授权全文下载的后备通道；未安装时自动跳过 |

控制台内置的开放获取与校园网直连下载由本机 Python HTTP 请求直接完成，**不依赖 Ego Lite，也不要求安装 Node.js**。

---

## 安装、启动与后台自启

以下均在仓库根目录下执行，启动后在浏览器访问 **[http://127.0.0.1:8765](http://127.0.0.1:8765)**。

### macOS

```bash
python3 -m local.installer
.venv/bin/python -m paper_radar ui
```

配置登录后自动启动（`launchd`）：

```bash
.venv/bin/python -m local.launchd.install
# 卸载：.venv/bin/python -m local.launchd.install --uninstall
```

### Windows (PowerShell)

```powershell
py -3.12 -m local.installer
.\.venv\Scripts\python.exe -m paper_radar ui
```

配置登录后自动启动（Windows 任务计划）：请先关闭手动开启的控制台窗口，再运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\local\windows\console.ps1 -Install
# 卸载：powershell -ExecutionPolicy Bypass -File .\local\windows\console.ps1 -Uninstall
```

### Ubuntu / Linux

```bash
sudo apt update && sudo apt install -y python3-venv xdg-utils
python3 -m local.installer
.venv/bin/python -m paper_radar ui
```

配置登录后自动启动（`systemd --user`）：

```bash
.venv/bin/python -m local.linux.install
# 查看运行日志：journalctl --user -u paper-radar-console -f
# 卸载：.venv/bin/python -m local.linux.install --uninstall
```

### 安装依赖时使用代理

安装命令会创建或复用 `.venv`，优先从官方 PyPI 获取预编译包，并复用 pip 缓存。如果本机代理监听 7890，在安装命令末尾加上 `--proxy 7890`，例如 `python3 -m local.installer --proxy 7890`。默认沿用终端的代理环境变量，可用 `--direct` 直连。

### 首次初始化

新克隆仓库建议先清除示例历史记录并切换为通用空白模板。Windows 使用 `.\.venv\Scripts\python.exe` 执行同样的子命令。

```bash
# 云端定时 + 本机控制台（推荐：程序与个人数据双仓分离，便于一键更新）
.venv/bin/python -m paper_radar init --data-dir ../paper-radar-data
.venv/bin/python -m paper_radar -c ../paper-radar-data/config.yaml ui

# 纯本地模式：关闭后台自动拉取 GitHub
.venv/bin/python -m paper_radar init --force --local-only

# 单仓 Fork 协同（个人配置与代码在同一仓库）
.venv/bin/python -m paper_radar init --force --clean-reports
```

启动控制台后建议按以下顺序完成初次设置：

1. **系统设置 → 密钥与通知**：检查「环境状态」；若需推送飞书，按内置图文步骤填入 `FEISHU_WEBHOOK`、`FEISHU_SECRET` 并点「发送测试消息」验证；按需填入 `LLM_API_KEY` 等密钥后点「保存全部到本地 .env」（`.env` 已列入 `.gitignore`，权限为 `0600`，默认不随配置推送）。
2. **研究方向**：在「子方向编辑」填写研究主题，在「检索源与排序」调整 arXiv 分类与数据源。
3. **运行与计划**：在「订阅计划」确认周期。手动运行时，在「本地运行」选择投递方式再点「立即运行」。需要本机按计划运行时，点「开启本机定时」。
4. 若使用云端定时：在 **系统设置 → 密钥与通知** 点击「一键同步到 GitHub Secrets」，再点击右上角 **「推送配置」**。

---

## 左侧页面说明

侧边栏顶部提供**工作空间**切换下拉框与新建按钮，底部实时显示连接状态、未读数量与最近运行摘要；顶部工具栏提供后台任务提示、**「拉取云端」**（合并云端日报、运行记录与反馈，不动本地代码）与 **「推送配置」**（推送配置、Zotero 清单与本地数据，不推送代码改动）。

### 研究工作台

- **论文收件箱**
  - 顶部可切换 **收件箱 / 已归档 / 全部** 视图，以及 **紧凑 / 适中** 两种列表密度。
  - 搜索框支持按标题、作者、摘要、DOI、key、中文摘要与推荐理由检索，按 `/` 键可快速聚焦。
  - 筛选栏支持按日期（全部日期 / 最新一期 / 近 7 天 / 具体日期）、研究方向与排序方式（推送时间 / 评分从高到低 / 发表日期）过滤；展开「更多筛选」可按子方向、PDF 下载状态、获取途径（开放获取 / 需授权）与阅读/反馈状态过滤。
  - 勾选论文时按住 `Shift` 点击另一条可连选区间，顶部操作栏支持批量下载 PDF、归档、移出收件箱、标记已读，以及导出 `RIS`、`BibTeX`、`GB/T 7714` 格式引文。
  - 点击条目在右侧打开详情栏（按 `Esc` 关闭），可查看综合分与相关/新颖/实验分项、信号徽章、中文摘要与推荐理由、原文摘要、引用关联、PDF 下载与打开入口，以及「喜欢 / 不感兴趣（可选原因）」「加入追踪」「标为已读/未读」「归档」「移出收件箱」「允许重推」。
- **主动检索**
  - 用于执行一次性专题调研，不改动长期订阅方向。
  - 顶部提供 `专题调研`、`最新进展`、`种子扩展`、`经典综述` 四种预设，可填写研究目标、时间范围与检索来源（`arXiv`、`OpenAlex`、`Crossref 顶刊`、`Semantic Scholar`、`DeepSeek 网页检索`）。
  - 展开「高级选项」可指定显式检索词、种子论文 ID、临时 LLM 筛选提示词、自定义期刊 ISSN、勾选「仅限已订阅顶刊池」（按 ISSN 硬过滤并在 OpenAlex 无结果时自动回退 Crossref）与「核验预印本转正状态」，以及返回数量、是否「跳过已有去重」与是否「启用 LLM 精审与中文摘要」。
  - 检索结果会显示每篇论文的发表状态标签（正式见刊 / Early Access / 备注录用 / 预印本），保存在本地历史（最多保留最近 50 条），支持单篇或批量加入收件箱、下载 PDF、加入追踪、导出 RIS/BibTeX，也可点击「转为长期方向」写入 `config.yaml`。
- **下载管理**
  - 顶部展示「下载通道状态」（每条通道是否启用、当前是否可用及说明）与当前保存路径，提供「打开下载目录」「修改下载目录」「导出已下载 RIS」按钮。校园网直连通道会自动识别 IEEE Xplore 文章链接并校验是否为真实 PDF。
  - 「添加下载」文本框支持每行粘贴一个 DOI、arXiv ID 或题名批量入队。
  - 下方分为「任务队列」（可筛选全部任务 / 仅 PDF 下载 / 进行中 / 待认证与失败，查看每个条目的通道尝试记录与日志，失败或待认证条目可直接重试）和「已下载文件」（支持关键词过滤、查看首页识别出的正式出版稿 / Early Access / 预印本标记、打开 PDF、在系统文件管理器定位文件、单篇删除或清理 30 天前 / 全部缓存）。
- **追踪清单**
  - 支持输入 arXiv ID、DOI、OpenAlex ID 或标题（可展开详细字段）添加重点基线论文，也可在下方添加追踪学者 ID（如 OpenAlex 作者 ID、ORCID 或 Semantic Scholar ID）。
  - 点击「全部刷新追踪」或单篇「刷新此篇」后，界面会显示预印本是否已转正为正式期刊（含期刊名、年份、卷期页码与 DOI）以及新增的正向引用列表（含关键引用标记与引文上下文）。

### 订阅与兴趣

- **研究方向**（页面右上角提供「撤销更改」「校验配置」「保存配置」按钮，有未保存更改时左侧导航会显示提示点）
  - **兴趣画像总览**：独立开关三类附加信号——`手动正负种子`、`Zotero 集合种子`、`收件箱点赞 / 踩反馈`，并以卡片形式汇总各子方向的语义描述、检索词、正负种子数与反馈明细，支持在卡片内直接撤销反馈。
  - **子方向编辑**：按大方向筛选，新增、编辑或删除子方向（`id`、`direction`、`name`、`query`、`description`、`extra_queries` 与正负种子）。
  - **领域过滤与自检**：配置全局领域边界规则（`domain.enabled`、`scope_prompt`、`strong_in`、`weak_in`、`exclude`、`embedding_negative` 与 `direction_gates`）；下方的「规则自检」面板可在线编辑 `data/eval_set.json` 样例并离线验证领域过滤、方向门槛与去重规则（不联网、不消耗 LLM 额度）。
  - **检索源与排序**：配置 `arXiv`、`OpenAlex`、`Semantic Scholar`、`DeepSeek 网页检索`、`期刊订阅 (sources.journals)`（提供常用期刊快捷按钮）与 `官方 RSS 源` 的开关、回溯天数和上限，以及 `ranking` 参数（`top_k`、`top_n`、`min_relevance`、`exploration_slots`、`per_direction_min`、`mmr_lambda`）。
- **Zotero**
  - 顶部状态栏分别显示「本机 Zotero（Local API / sqlite 只读）」与「云端 Zotero Web API」的读取状态。
  - 支持设置后台自动刷新间隔（分钟，设为 `0` 表示仅手动刷新）以及 `.gitignore` 风格的路径排除规则。
  - 「集合与角色映射」树状列表为每个集合提供两个相互独立的控制项：左侧勾选「用于去重」，右侧下拉选择「兴趣来源（不参与 / 正种子 → 指定子方向 / 负种子 → 指定子方向）」。调整后点击右上角「保存并导出清单」，控制台会读取本地 Zotero 并写入脱敏清单 `data/zotero_manifest.json`（不上传集合名、个人笔记或本地附件路径）。

### 系统管理

- **运行与计划**
  - **订阅计划**：按北京时间选择常用周期或自定义频率与时间，保存时同步写入 `config.yaml` 与 `.github/workflows/daily.yml` 的 UTC cron；可开关 `auto_lookback`（自动补齐上次成功运行至今并叠加重叠天数）或固定 `lookback_days`，以及「无新论文时跳过飞书通知」和周报配置。
  - **云端定时**位于「订阅计划」底部。通过 `gh` 读取 GitHub Actions 状态和云端当前周期，可暂停、恢复或立即触发。修改计划后，在右上角点「推送配置」同步到云端。
  - **本地运行**提供「立即运行」和「试运行」，可临时指定抓取天数和投递方式。「本机定时」按已保存的订阅计划运行。同时启用云端定时时，若本机已同步到当前时段的云端成功记录，本机将跳过补跑。
  - **最近运行任务**与**历史运行与各源召回统计**：查看本地后台任务日志，以及每次运行的模式、候选数、预筛数、入选数、评分器和各数据源召回数量。
- **系统设置**
  - **密钥与通知**：查看环境状态、配置飞书自定义机器人与测试按钮（高级折叠区支持飞书自建应用四项参数）、LLM 大模型（附 DeepSeek 快捷预设与可选思考深度设置）、Zotero 云端 Web API 密钥及 `zotero.enabled` 开关、嵌入模型与数据源密钥，支持保存到本地 `.env` 并一键同步到 GitHub Secrets。
  - **存储与偏好**：设置 PDF 下载文件夹（`local_downloads.dir`，留空默认 `.cache/downloads`）与启用的下载通道顺序；配置除 Zotero 之外的本地文献排除清单文件或 PDF 文件夹；配置仅保存在本机 `.cache/console.json` 的个人偏好（收件箱默认密度、操作者名称 `actor_name`、默认反馈作用域 `shared` / `personal`、本地运行默认投递方式）；提供 `reports/` 与 PDF 缓存的磁盘统计及清理按钮（30 天前 / 全部）。
  - **GitHub 连接与多账号**：查看本机 `gh` 已登录账号并为当前仓库单独绑定账号；查看当前分支与远端提交差异，执行「拉取云端数据」「推送配置到云端」「同步远端代码到本地」，开关「后台自动拉取 GitHub 日报」，以及配置仅作用于控制台请求的 GitHub 网络代理（使用系统环境变量 / 直接连接 / 指定 HTTP(S) 代理或本机端口）。
  - **工作空间**：查看已注册工作空间、切换当前工作空间、移出列表，或绑定已有 `config.yaml` / 指定新目录初始化模板；选择 Hybrid 或 Cloud 模式初始化时会自动生成引用官方引擎的 `.github/workflows/daily.yml`，实现程序代码与个人数据分离。
  - **版本与更新**显示运行中的版本、Git 提交号与当前检查的更新源（配置了 `upstream` 远端时优先检查 `upstream`）。控制台自动检查发布标签，默认检查稳定版，可切换到包含预发布版本的 Beta 频道。

### 「运行与计划」与「系统设置」的职责边界

| 事项 | 入口 |
|---|---|
| 推送周期、回溯天数、周报开关 | 运行与计划 → 订阅计划 |
| 手动立即运行 / 试运行 / 投递方式 / 本机定时开关 | 运行与计划 → 本地运行 |
| GitHub Actions 暂停、恢复、立即触发 | 运行与计划 → 云端定时 |
| 历史运行记录与各源召回统计 | 运行与计划 → 历史运行与各源召回统计 |
| 飞书、LLM、Zotero Web API、数据源密钥 | 系统设置 → 密钥与通知 |
| PDF 下载目录与通道、界面主题与密度、操作者与反馈作用域 | 系统设置 → 存储与偏好 |
| 历史报告与 PDF 缓存清理 | 系统设置 → 存储与偏好（PDF 缓存也可在 下载管理 → 已下载文件 清理） |
| GitHub 账号绑定、代码同步、自动拉取开关、网络代理 | 系统设置 → GitHub 连接与多账号 |
| 多工作空间注册、初始化与切换 | 系统设置 → 工作空间（或侧边栏顶部下拉框） |
| 查看版本、切换更新频道、更新本机代码 | 系统设置 → 版本与更新 |

---

## 更新本机控制台

在「系统设置 → 版本与更新」点击「一键更新」，确认后按所选标签更新本机程序仓库分支。若本地仓库配置了 `upstream` 远端，控制台会优先从 `upstream` 检查并拉取发布标签。该分支需要能快进到选中的发布提交；如果将个人配置与历史数据放在独立工作空间（推荐的双仓模式），程序分支保持干净，可始终直接快进更新。若单仓 Fork 提示分支分叉，请先合并上游提交或改用独立数据工作空间。

仅在依赖文件发生变化时，更新任务才调用当前 Python 环境里的 pip。安装使用官方 PyPI，并沿用「GitHub 连接与多账号」里的代理模式。安装失败可在原页面重试。任务结束后按页面提示重启控制台。

顶栏的主题按钮可在浅色和深色之间切换。「存储与偏好 → 界面主题」也可设为跟随系统。设置保存在当前浏览器。

## 收件箱操作与缓存清理语义

以下操作在页面上位置相近，但作用对象与可逆性各不相同：

| 操作 | 修改内容 | 是否影响去重？ | 是否删除本地文件？ | 如何恢复 |
|---|---|---|---|---|
| **归档** | 将条目标记为 `inbox_state = archived` | 否，仍计入已推送历史 | 否 | 在「已归档」视图点击「移回收件箱」 |
| **移出收件箱** | 将条目标记为 `inbox_state = hidden` | 否，仍计入已推送历史 | 否 | 在「全部」视图输入关键词搜索该论文，在详情栏点「移回收件箱」 |
| **移回收件箱（恢复）** | 将条目标记为 `inbox_state = active` | 否 | 否 | — |
| **允许重推（允许重新推荐）** | 将条目标记为 `dedup_cleared = true` | **是**，该篇不再参与历史去重，后续运行可能再次推荐 | 否 | 界面不提供撤销；点击后按钮变为「已允许重推」并禁用 |
| **清理 30 天前报告 / 清空全部报告** | 删除 `reports/` 目录下的 `.md` / `.html` / `.json` 文件 | 否 | **是** | 不可恢复（收件箱论文记录仍在 `data/pushed.jsonl`） |
| **清理 30 天前 PDF / 清空 PDF 缓存** | 删除下载目录内的 PDF 文件与本地下载索引记录 | 否 | **是** | 不可恢复，需要时可重新下载 |

---

## PDF 下载通道与顺序

本机下载按照 `config.yaml` 中 `local_downloads.providers` 的配置顺序依次尝试，命中有效 PDF 后即停止并记录到任务详情：

1. `open_access`（**开放获取**）：依次尝试 arXiv、OpenAlex、Unpaywall、HAL、CORE、OpenAIRE 等开放获取通道。
2. `direct_http`（**校园网直连 HTTP**）：使用本机网络请求出版商或 DOI 页面（配置 `institution.enabled: true` 时才会先尝试 DOI 跳转），从页面元信息提取 PDF 地址并校验文件头与首页信息。**此步仅使用 Python HTTP 请求，不需要 Ego Lite 或 Node.js。**
3. `nature_downloader`（**可选浏览器通道**）：仅当本机安装了 Node.js 与 `nature-downloader` 脚本时可用；未安装或未配置时自动跳过，不影响前两步。

在 `config.yaml` 中启用 `institution.enabled: true` 后，无开放获取链接的闭源论文条目还会附上 WebVPN / CARSI 手动访问按钮（默认模板指向北京理工大学，可在 `institution` 段下通过 `webvpn_base`、`webvpn_key`、`idp` 字段替换为所在机构地址）。

---

## 多 GitHub 账号绑定与多工作空间

### 仓库级 GitHub 账号绑定

- 在 **系统设置 → GitHub 连接与多账号** 中会读取本机 `gh auth status` 返回的已登录账号列表。
- 为当前仓库选择某个账号后，控制台仅在当前仓库调用 `gh` 命令或执行同步时读取该账号的令牌并注入 `GH_TOKEN`，**不会执行 `gh auth switch`**，也不会更改终端或其它仓库的默认 `gh` 登录状态。

### 多工作空间切换

- 工作空间注册表保存于 `~/.paper-radar/workspaces.json`（可通过环境变量 `PAPER_RADAR_WORKSPACES_FILE` 指定自定义路径）。
- 每个工作空间对应一个独立的 `config_path`、运行模式（`local` / `hybrid` / `cloud`）与对应目录的数据和缓存文件。
- 可通过侧边栏顶部下拉框或 **系统设置 → 工作空间** 切换；如果当前页面存在未保存的 `config.yaml` 修改，切换前会弹窗确认。
- 在列表中点击「移出列表」**只移除注册记录，不会删除硬盘上的任何文件**；当前正在使用的工作空间无法直接移出。

---

## 常见报错与排查

| 现象或提示 | 常见原因 | 处理方法 |
|---|---|---|
| `未找到已登录的 GitHub 账号，请运行 gh auth login` | 未安装 `gh` 或本机尚未登录 GitHub CLI | 纯本地使用可忽略；如需在控制台操作云端 Actions 或 Secrets，请在终端执行 `gh auth login` 后刷新页面。 |
| `当前配置目录没有 Git 工作区` | 直接下载了 ZIP 压缩包而非 `git clone` | 纯本地使用不受影响；如需云端同步，请通过 `git clone` 获取仓库。 |
| `未读取到本机 Zotero 集合` / `找不到 Zotero 数据库` | Zotero 数据目录不在默认位置，或数据库正被占用 | 确认 `~/Zotero/zotero.sqlite` 存在，或打开 Zotero 客户端并开启本地只读 API（`127.0.0.1:23119`）；仅用云端同步时可在「系统设置 → 密钥与通知」填写 Zotero Web API 密钥。 |
| 发送飞书测试消息报错或签名校验失败 | `FEISHU_WEBHOOK` 填错或 `FEISHU_SECRET` 与群机器人安全设置不一致 | 检查群机器人的安全设置是否开启了「签名校验」，重新复制对应 Webhook 与密钥保存后重试。 |
| 下载状态为 `待登录认证 (carsi_waiting_user)` 或提示 `出版商需要登录` | 目标文献为闭源期刊且当前网络无直接全文权限 | 在校园网环境下重试，或点击条目附带的「前往校园网认证」/ WebVPN 按钮完成登录后再点「重试下载」。 |
| 同步时提示 `分支已分叉`、`有未提交改动` 或 `有内容冲突` | 本机与远端同时修改了 `config.yaml` 等配置文件 | 先在终端或「GitHub 连接与多账号」查看工作区差异；本地有未提交代码改动时先提交或暂存，配置文件冲突按提示合并后再点「推送配置」。 |
| 控制台打不开或提示端口被占用 | 已有另一个控制台进程（如开机自启服务）占用了 `8765` 端口 | 先停止已有进程或自启任务后再启动；若已开启开机自启，直接打开 `http://127.0.0.1:8765` 即可。 |

---

如需了解目录结构、命令行子命令、状态文件合并机制与本地测试，请阅读 [开发与维护文档（docs/DEVELOPMENT.md）](DEVELOPMENT.md)。
