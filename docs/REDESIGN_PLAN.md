# paper-radar 架构升级与本机常驻控制台实施计划

本文档是 `paper-radar` 后续改造的唯一依据（Single Source of Truth）。目标是将现有定时脚本升级为“可自定义研究方向、云端 CI 与本地双模共存、自带本机常驻 `localhost` 控制台、免云同步对接本地 Zotero、并与 Agent Skill 协作”的文献雷达。

---

## 1. 设计边界与核心决策

### 1.1 明确不做什么（守住系统边界）

- **不做重型全文精读与 OCR**：不接入 MinerU、GROBID 或全文证据审稿。单篇深读交给对话里的 Agent，调用本机已有的 `nature-paper-card` 或 `nature-paper-xray`。
- **不做重型自动多轮调研（Agentic Survey）**：不在 `paper-radar` 主引擎里写多轮自主规划搜索的 Agent 框架。专题调研由你使用的 Agent 驱动，本仓库只提供可复用的原子脚本和 Skill。
- **不做 Zotero 客户端插件（`.xpi`）**：不维护 Zotero 插件。本地 Zotero 的去重、集合映射和 PDF 获取全部统一收拢到本机常驻 `localhost` 控制台完成，导出的 `.ris` 或 PDF 文件可直接拖入或导入 Zotero。
- **不堆叠复杂 CLI 子命令**：主程序入口保持极简（`python -m paper_radar run` 和 `python -m paper_radar ui`），日常操作全部通过 `localhost` 网页控制台完成。

### 1.2 四个必须提前落地的工程决策

1. **云端 CI 与本地双模共存，拆掉二进制 `state.sqlite` 提交**：当前 `.github/scripts/commit-state.sh` 直接提交二进制 `data/state.sqlite` 并在冲突时 `git rebase`。只要云端和本地同时写入，必然发生二进制冲突。改造后将“持久状态”拆为可合并的纯文本 JSONL/JSON，将“临时 API 缓存”移出 Git。
2. **无 Zotero 云同步时的单向脱敏同步**：你不使用 Zotero 云同步，云端无法访问本机数据库。由本机常驻控制台定期（或点击按钮）只读读取本地 `~/Zotero/zotero.sqlite`（或 Zotero 本地只读 API），导出脱敏清单 `data/zotero_manifest.json` 推到 Git 仓库。**该文件严格单写者（仅本地写、云端只读）**，云端据此同时完成去重和兴趣正种子导入。
3. **本机常驻 `localhost` 控制台（轻量、零前端构建链）**：用纯 Python（标准库或轻量 FastAPI/Starlette）加单页静态 HTML/JS 实现，通过 macOS `launchd` 开机静默常驻，仅监听回环地址 `http://127.0.0.1:8765`（不对外暴露端口）。平时几乎 0 CPU，浏览器书签随手打开即可使用。
4. **复用本机已有文献 Skills，不重复造轮子**：本地闭源下载（知网、校园网 IEEE/ScienceDirect、出版商 API）直接复用 `nature-downloader` 的路由与状态规范；批量下载输入输出借鉴 `paper-finder`；常规临时检索和引文核对留给 `nature-academic-search`。

---

## 2. 总体架构：云端 CI + 本机常驻控制台

```mermaid
flowchart LR
    subgraph Local["本机 Mac（校园网 + 本地 Zotero）"]
        Browser["浏览器书签\nhttp://127.0.0.1:8765"]
        Console["本机常驻控制台\nlocal/server.py (launchd 守护)"]
        ZDB["本地 Zotero\n(zotero.sqlite 只读快照 / 127.0.0.1:23119)"]
        Fetcher["后台异步下载队列\nlocal/fetch_pdf.py\n(OA 瀑布流 + nature-downloader / Ego Lite 校园网 + PyMuPDF 校验)"]
        LocalRun["本地备选运行\npaper_radar run --mode local"]
        Skill["仓库内置 Skill\nskills/paper-radar/"]

        Browser <--> Console
        ZDB --> Console
        Console --> Fetcher
        Console --> LocalRun
        Skill --> Fetcher
    end

    subgraph Repo["Git 仓库（纯文本状态，可合并）"]
        Cfg["config.yaml\n(domain / topics / watchlist / schedule)"]
        Manifest["data/zotero_manifest.json\n(单写者：仅本地写)"]
        History["data/pushed.jsonl\ndata/feedback.jsonl\ndata/versions.json\ndata/runs.jsonl"]
        Eval["data/eval_set.json\n(回归测试样本)"]
    end

    subgraph Cloud["云端 CI（GitHub Actions，默认主力）"]
        Cron["可调定时触发\n(cron + auto_lookback)"]
        Core["paper_radar 核心管线\n(多源召回 / Citation Radar / 去重 / 打分 / OA PDF)"]
        Feishu["飞书卡片 + OA PDF 文件\n+ 北理工 WebVPN / CARSI 按钮"]

        Cron --> Core --> Feishu
    end

    Console <--> Cfg
    Console --> Manifest
    Console <--> History
    Console <--> Eval
    Cfg --> Core
    Manifest --> Core
    History <--> Core
    History <--> LocalRun
    Cfg --> LocalRun
    LocalRun --> Feishu
    Cloud -. "GitHub 自动提交最新推送\n控制台定时/一键 git pull 同步展示" .-> Console
```

### 双模能力对照

| 能力 | 云端 CI（默认主力） | 本机常驻控制台（增强 + 备选） |
|---|---|---|
| 定时雷达推飞书 | 主力，Mac 合盖照常运行，同时把结果提交到 GitHub | 定时或一键从 GitHub 拉取最新推送同步展示；也可本地手动/定时运行作备选 |
| 日报 / 周报阅读与筛选 | 飞书卡片推送（移动端随时看） | 控制台按日期/方向/状态展示完整卡片（含 TL;DR、推荐理由、摘要、引用标注），支持搜索与未读筛选 |
| PDF 获取与直接下载 | 推送 OA 直链 / 飞书文件，闭源给 WebVPN 与 CARSI 按钮 | **控制台每篇卡片直接点下载**：OA 论文一键落盘或浏览器打开，闭源论文走校园网异步队列下载并校验；已落盘论文直接一键打开本地 PDF |
| Zotero 去重与兴趣导入 | 读取 `data/zotero_manifest.json` | 实时只读扫描本机 Zotero，后台定时或一键刷新清单并 push |
| 研究方向 / 频率 / 期刊配置 | 读取 `config.yaml` | 可视化表单编辑、即时校验、同步更新 workflow cron |
| 喜欢 / 不喜欢反馈 | 保留 GitHub Actions 入口 | 页面点按钮直接写 `data/feedback.jsonl`，随同步推回 GitHub |
| 引用追踪与预印本转正 | 挂在日常 / 周报管线提醒 | 控制台查看每篇追踪论文的引用上下文与转正状态，支持手动刷新 |
| 配置修改效果回归验证 | CI 跑单元测试 | 控制台一键跑 `eval_set.json` 召回/过滤自检 |

---

## 3. 核心引擎改造（云端与本地共享）

本节改动落在 `paper_radar/` 核心包，云端 CI 和本地模式共用同一套代码。

### 3.1 领域过滤与研究方向完全配置化

当前源码有 4 处把领域写死为“城市结构化道路车辆”，既会误杀越野无人车论文，又阻碍以后切换研究方向：

- `paper_radar/rank/signals.py`（第 33～90 行）：`_STRONG_DRIVING` 缺少非结构化与越野词；论文只要在摘要中对比足式或四足机器人（如 `VLM-GroNav`），就会命中 `_OFF_VEHICLE` 被提前判为 `out`。
- `paper_radar/rank/llm.py`（第 22～25 行）：`_SCOPE` 提示词硬编码限制为“道路上的自动驾驶 / 道路车辆”。
- `paper_radar/rank/score.py`（第 84～180 行）：`off_neg` 负向词和 `"运动控制"` 方向配额名称写死在排序逻辑中。
- `config.yaml`（第 30～38 行）：缺少 4 本核心期刊和越野基准数据集。

**改造方案**：

1. 在 `config.yaml` 增加 `domain` 配置段，外置全部领域规则与 LLM 范围提示词：

```yaml
domain:
  enabled: true
  scope_prompt: >-
    研究对象为地面无人车辆与自动驾驶车辆（包含城市/高速结构化道路与非结构化越野地形），
    覆盖运动规划、车辆动力学与控制（含 MPC/参数优化）、场景生成、面向车辆的 VLM/LLM。
    纯机械臂、抓取、仓储多机器人、无人机、纯足式机器人（未迁移到轮式/履带车辆）给 1-3 分。
  strong_in:
    - autonomous driving
    - autonomous vehicle
    - off-road
    - unstructured terrain
    - traversability
    - unmanned ground vehicle
    - darpa racer
  weak_in:
    - vehicle
    - driving
    - path tracking
    - tire model
    - 无人车
    - 智能车辆
    - 轨迹跟踪
    - 模型预测控制
    - 非结构化
    - 越野
  exclude:
    - robotic manipulator
    - gripper
    - warehouse
    - surgical robot
    - quadrotor
    - humanoid
    - quadruped
  embedding_negative: >-
    robotic manipulator arm grasping gripper warehouse surgical robot quadrotor UAV
  direction_gates:
    运动控制:
      require_patterns:
        - "path[- ]tracking|trajectory[- ]tracking|model predictive control|\\bmpc\\b|\\bcontrollers?\\b|parameter (?:tuning|estimation)|dynamics identification|轨迹跟踪|模型预测控制"
      reject_title_patterns:
        - "trajectory planning|motion planning|path planning|trajectory prediction|motion prediction"
```

2. `signals.py`、`llm.py`、`score.py` 改为读取 `cfg["domain"]`，未配置时退回默认配置。以后切换任意学科方向（例如具身智能、无人机、通用机器人），只改 `config.yaml`（或在控制台点选），不改 Python 代码。
3. 补齐当前课题所需的期刊、基准与正种子：
   - 新增英文核心期刊：`Transportation Research Part C`（`0968-090X`）、`Journal of Field Robotics`（`1556-4959`）、`IEEE Transactions on Field Robotics`（`2997-1101`）、`Annual Reviews in Control`（`1367-5788`）。
   - 新增越野基准：`rellis-3d`、`orfd`、`goose`、`tartandrive`、`darpa racer`。
   - 预置中文核心期刊候选（默认可按需开关）：《机械工程学报》（`0577-6686`）、《汽车工程》（`1000-680X`）、《中国公路学报》（`1001-7372`）、《兵工学报》（`1000-1093`）、《自动化学报》（`0254-4156`）、《北京理工大学学报》（`1001-0645`）。
   - 补充 `ctrl_vlm_scene_param`、`ctrl_scene_similarity_param`、`ctrl_mpc` 的高相关正种子（含 `VLM-MPC` `ARXIV:2408.04821` 等）。

### 3.2 状态存储拆分：纯文本持久层 + 不入 Git 缓存层

- **入 Git 的纯文本持久层（`data/`）**：
  - `data/pushed.jsonl`：已推送记录（`key`、`norm_title`、`title`、`authors`、`published`、`venue`、`abstract`、`arxiv_id`、`doi`、`openalex_id`、`topic`、`direction`、`score`、`pushed_at`、`payload`：含 `llm.tldr`、`llm.reason`、`signals`、`pdf_url`、`publisher_url`、`code_url`、`access_buttons`、`citation_context`），确保控制台从 GitHub 拉取后能完整还原飞书卡片上的全部信息与直达链接。
  - `data/feedback.jsonl`：点赞与点踩记录（`key`、`label`、`topic`、`title`、`s2_ref`、`created_at`）。
  - `data/versions.json`：预印本 `arxiv_id` 与正式出版 `doi / venue / volume / issue / pages / year` 的关联表。
  - `data/runs.jsonl`：每次运行的日期、模式（`ci` / `local`）、各源召回计数（`per_source`）和汇总统计。
  - `data/zotero_manifest.json`：本地 Zotero 导出的脱敏清单，**仅由本地写入，CI 只读**。
  - `data/eval_set.json`：人工核实的正样本与负样本集，供本地一键验证配置修改效果。
- **不入 Git 的本地缓存与下载索引（`.cache/`）**：
  - `.cache/radar_cache.sqlite`：存放 OpenReview 评分、PDF 负缓存、S2 种子摘要等可再生数据；云端通过 `actions/cache` 复用，本地留在 `.cache/` 并加入 `.gitignore`。
  - `.cache/local_downloads.json`：记录本机已下载并校验通过的 PDF 本地路径、来源、SHA-256 与下载时间（绝不入 Git），控制台据此在卡片上直接显示“已落盘 · 打开 PDF”。
- **兼容迁移**：提供一次性迁移脚本将现有 `data/state.sqlite` 无损导出为 JSONL，保持 `Store` 对外方法签名兼容，同步更新 `.github/scripts/commit-state.sh` 支持 JSONL 去重合并。

### 3.3 四个低成本、高收益的核心引擎修补

1. **Unicode / 中文标题规范化（`paper_radar/models.py`）**：将 `norm_title()` 改为保留英数字与 CJK 字符（`[\u4e00-\u9fff]`），全角转半角，修复中文标题规范化变空字符串导致的误去重问题；同步优化 `dedup.py` 对短中文标题的长度阈值。
2. **正式摘要与网页摘要分离（`paper_radar/sources/deepseek_search.py`）**：记录 `abstract_source`（优先级：`arxiv` / `openalex` / `s2` > `search_summary`）；`apply_biblio()` 获取到学术库正式摘要时无条件覆盖网页摘要。
3. **IEEE Hybrid OA 直链与出版商 PDF 元数据（`paper_radar/pdf.py`）**：命中包含 `arnumber` 的 IEEE URL 时，自动追加 `https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber={arnumber}&ref=` 候选链接交给 `confirm_pdf()` 做 `%PDF` 字节头校验；闭源论文自动跳过并回落至北理工 WebVPN/CARSI 按钮。
4. **评分与去重防呆（借鉴 `nature-literature-pipeline`）**：`dedup.py` 扩展为 DOI / arXiv ID / OpenAlex ID / 规范化标题四重去重；`rank/llm.py` 强制校验各项分值范围（1～10）和总分边界；S2 限流或不可用时平滑降级到 OpenAlex + Crossref + arXiv。

### 3.4 推送频率可调与自动回溯窗口

- `.github/workflows/daily.yml` 顶部清晰标注 cron 模板，并支持由本机控制台修改推送频率后一键同步。
- `config.yaml` 新增 `schedule` 配置，`pipeline.py` 读取 `data/runs.jsonl` 上次非 `dry_run` 成功运行时间，自动取 `min(max_lookback_days, max(min_lookback_days, 间隔天数 + 1))`，彻底避免调低频率后漏论文：

```yaml
schedule:
  cron: "30 0 */2 * *"        # 示例：每 2 天北京时间 08:30；由控制台同步写入 workflow
  auto_lookback: true
  min_lookback_days: 3
  max_lookback_days: 14
```

### 3.5 Citation Radar 与预印本正式发表追踪

- **新增 `paper_radar/sources/citations.py`**：
  - 追踪来源：`config.yaml` 的 `watchlist.papers` + `feedback.jsonl` 中点赞论文（受 `max_seeds_per_run` 上限控制）。
  - 同时使用预印本 `arxiv_id` 和正式版 `doi`（从 `data/versions.json` 读取）查询 Semantic Scholar `/citations` 与 OpenAlex `cites`，拉取近期新增正向引用。
  - 若 S2 返回 `contexts`、`intents`、`isInfluential`，提取关键引用说明，在飞书卡片中标注（例如：`引用了 VLM-MPC（实验基线 / 关键引用）`）。
  - 可选追踪 `watchlist.authors`（只接受 OpenAlex Author ID、S2 Author ID 或 ORCID，拒绝按纯姓名匹配）。
- **预印本转正追踪（`paper_radar/weekly.py` + 控制台手动触发）**：
  - 检查 `watchlist` 和点赞记录中尚无正式期刊 DOI 的 arXiv 论文，调用 OpenAlex 和 Crossref（`is-preprint-of` 关系 + 标题作者核对）。
  - 发现正式发表后写入 `data/versions.json`，关联新旧 ID 防止重复推送，并在周报卡片提示。

---

## 4. 本机常驻 `localhost` 控制台设计（核心新模块）

控制台代码独立放在 `local/` 目录，由 macOS `launchd` 守护开机自启，仅监听 `http://127.0.0.1:8765`（不暴露到局域网，带简单本机安全校验）。既然常驻本机，就把**之前因“单次拉起不便”而推迟的功能一并收拢进来**，一次性解决配置、Zotero、闭源下载、追踪和导出的全部日常操作。

### 4.1 控制台 6 个核心页面

| 页签 | 解决的痛点 | 核心功能 |
|---|---|---|
| **1. 日报 / 周报阅读与直接下载** | 飞书翻历史麻烦、无法直接批下闭源文 | 与飞书同步展示从 GitHub 拉回的最新日报与历史推送（按日期、方向、子方向、是否已下载、OA/闭源筛选与搜索，完整显示分数、TL;DR、推荐理由、摘要、引用标注）；**每篇卡片同时提供自动下载与手动直达**：OA 论文一键落盘或直接打开；闭源论文既可点“校园网下载”进后台队列自动落盘，也保留底部直达链接（**出版社原文页 / DOI** 在校园网 IP 下直接点开看，**WebVPN / CARSI** 按钮在校外点开看，方便顺手用浏览器里的 Zotero Connector 收藏）；已落盘的直接点“打开 PDF / 定位文件”；支持一键 👍 / 👎、加入 Watchlist，勾选多篇导出 **GB/T 7714 / BibTeX / RIS**（`.ris` 双击直接进 Zotero） |
| **2. 闭源下载队列（异步后台）** | 批量下 IEEE/知网无进度、怕下错文件 | 常驻后台任务队列 + 实时状态刷新；支持从推送列表点选或手动粘贴 DOI / arXiv / 中文题名批量下载；分流走 `paper_radar.pdf` OA → `nature-downloader` / 校园网浏览器会话（CNKI / IEEE / ScienceDirect）→ PyMuPDF `%PDF` + 页数 + 首页标题校验；显示结构化状态（`open_access_downloaded` / `downloaded` / `carsi_waiting_user` / `no_authorized_pdf_found`），一键打开下载目录或导出 `.ris` |
| **3. 本地 Zotero 同步与映射** | 不用云同步、不想维护 Zotero 插件 | 只读扫描 `~/Zotero/zotero.sqlite`（自动拷贝临时副本防锁库，也支持 Zotero 本地只读 API `127.0.0.1:23119`）；可视化展示你的 Zotero 文件夹树；支持 `gitignore` 风格勾选“排除去重文件夹”和“集合 → 研究子方向”映射；支持**后台定时自动刷新**或一键导出 `data/zotero_manifest.json` |
| **4. 追踪清单与引用动态（Watchlist）** | 难跟踪核心论文的后续改进与转正 | 可视化管理重点论文与作者 ID；展示每篇论文的“预印本 ↔ 正式期刊版”状态、最新正向引用列表及引用上下文；支持对单篇论文一键手动刷新引用和发表状态 |
| **5. 方向、期刊与频率配置** | 手改 YAML 易出错、中文期刊覆盖率难评估 | 表单化编辑 `domain` 领域范围、`topics` 子方向（名称、描述、正负种子）、英文与中文核心期刊 ISSN、官方 RSS 和推送频率（同步改 `daily.yml` cron）；保存前自动跑 `validate_config` 防写坏；内置 **各源召回统计表**（读取 `runs.jsonl` 的 `per_source`，直观判断新增中文期刊 ISSN 有没有真正召回文章） |
| **6. 运行控制、回归测试与 GitHub 双向同步** | 云端与本地状态不同步、改配置不知有没有副作用 | **GitHub 双向同步**：支持后台定时（如每 30 分钟或打开网页时）自动从 GitHub 拉取云端 CI 最新推送的 `pushed.jsonl` / `versions.json` / `runs.jsonl`（安全合并，不覆盖本地未提交配置）；顶部常驻 **“从 GitHub 更新”** 与 **“推送本地改动到 GitHub”** 按钮（也可按需一键拉取仓库代码更新）；支持本地 `--dry-run` / `--mode local` 实时看日志、一键开关本地定时备选、以及一键运行 **`eval_set.json` 回归自检** |

### 4.2 本机 HTTP API 约定（`local/server.py`）

后端保持极简 REST + SSE（或轻量轮询），方便网页和后续脚本调用：

- `GET /api/overview`：仓库 git 状态、远端是否有新提交、上次运行统计、Zotero 清单时间、后台任务数。
- `GET /api/papers` / `POST /api/feedback` / `POST /api/export`：按日期/方向/关键词筛选推送列表（合并本地已下载状态）、记录点赞点踩、导出 GB/T 7714 / BibTeX / RIS。
- `GET /api/papers/{key}/pdf` / `POST /api/papers/{key}/open`：在浏览器直接预览或下载已落盘的本地 PDF，或在 Finder 中定位文件。
- `GET /api/config` / `PUT /api/config` / `POST /api/config/validate`：读写校验 `config.yaml` 与 workflow cron。
- `GET /api/zotero/tree` / `POST /api/zotero/sync`：只读读取本机 Zotero 集合树、导出 `data/zotero_manifest.json`。
- `POST /api/fetch` / `GET /api/jobs/{id}`：提交单篇或批量 PDF 下载任务（OA 直下或闭源校园网下载）、查询异步队列进度与校验日志。
- `GET /api/watchlist` / `POST /api/watchlist` / `POST /api/watchlist/refresh`：管理追踪论文、手动查引用与正式发表状态。
- `POST /api/run` / `POST /api/eval`：触发本地运行、运行回归评估集。
- `POST /api/git/pull` / `POST /api/git/sync`：从 GitHub 拉取云端 CI 最新推送结果（及可选代码更新，采用 JSONL 安全去重合并）；推送本地修改的配置、Zotero 清单和反馈到 GitHub。

### 4.3 本地分层 PDF 获取器（`local/fetch_pdf.py`）

统一服务于控制台下载队列和 Agent Skill，严格遵守合法访问边界（不存 Cookie 到仓库、不绕过验证码、不碰影子库）：

1. **L1 开放获取**：优先调用 `paper_radar.pdf` 全套瀑布流（arXiv、S2、OpenAlex、Unpaywall、HAL、CORE、OpenAIRE、IEEE `stampPDF`）。
2. **L2 闭源与中文回退（复用 `nature-downloader` 规范与通道）**：
   - 中文文献直走 CNKI 路由，复用你已登录校园网权限的浏览器会话（如 Ego Lite / Chrome 远程调试，点击 `#pdfDown` 前移除 `target="_blank"` 捕获下载）。
   - 英文闭源（IEEE、ScienceDirect 等）：若配置了出版商 API Key 先走 API，否则在校园网浏览器上下文拉取（IEEE `stampPDF/getPDF.jsp` 超时设为 60 秒）。
   - 登录过期或不在校园网时，返回结构化状态 `carsi_waiting_user` / `no_authorized_pdf_found` 与北理工 WebVPN/CARSI 链接，由用户在浏览器里完成认证后点重试。
3. **L3 PyMuPDF 落盘校验**：检查 `%PDF-` 文件头、文件大小、页数大于 0、首页文本与目标标题或 DOI 相似度，输出结构化 `logs.json`（沿用 `paper-finder` 风格）。

---

## 5. 仓库内置 Agent Skill（`skills/paper-radar/`）

不把专题调研塞进主引擎，在仓库内提供一套轻量 Skill，供 Antigravity、Claude Code 和 Codex 等 Agent 直接调用现成脚本，避免每次调研重复写代码：

```text
skills/paper-radar/
├── SKILL.md                    # 触发条件、各脚本用法、与 nature-* skills 的边界说明
└── scripts/
    ├── cite_snowball.py        # 给定种子 DOI/arXiv，查正反向引用、引用上下文与版本映射（输出 JSON）
    ├── fetch_pdf.py            # 复用 local/fetch_pdf.py，支持批量 JSON 输入与 logs.json 输出
    ├── zotero_export.py        # 导出本地 Zotero 文献清单，直接作为专题调研排除表
    └── verify_bib.py           # 核验文献列表的正式出版信息，导出 GB/T 7714 / BibTeX / RIS
```

---

## 6. 规划目录结构

```text
paper_rader/
├── config.yaml                     # 新增 domain / schedule / watchlist / zotero.manifest 配置
├── data/
│   ├── pushed.jsonl                # 已推送历史（入 Git，可合并）
│   ├── feedback.jsonl              # 喜欢/不喜欢反馈（入 Git，可合并）
│   ├── versions.json               # 预印本 <-> 正式版映射（入 Git）
│   ├── runs.jsonl                  # 运行历史与各源召回统计（入 Git）
│   ├── zotero_manifest.json        # 本地 Zotero 脱敏清单（仅本地写、CI 读）
│   └── eval_set.json               # 核心论文与负样本回归集（入 Git）
├── .cache/                         # 不入 Git，存可再生 API 缓存 sqlite
├── paper_radar/
│   ├── sources/
│   │   └── citations.py            # 新增：轻量正向引用与作者追踪源
│   └── ...                         # 核心改造（domain 配置化、JSONL 存储、中文去重、IEEE 直链等）
├── local/
│   ├── server.py                   # 本机常驻 HTTP 服务（127.0.0.1:8765）与后台任务队列
│   ├── zotero_sync.py              # 本地 Zotero 只读扫描与 manifest 导出
│   ├── fetch_pdf.py                # 本地分层 PDF 获取与 PyMuPDF 校验
│   ├── bib_export.py               # GB/T 7714 / BibTeX / RIS 导出与正式版核验
│   ├── eval_runner.py              # 基于 eval_set.json 的配置回归自检
│   ├── web/
│   │   └── index.html              # 单页轻量控制台前端（无构建链）
│   └── launchd/
│       ├── com.paper-radar.console.plist   # 本机常驻控制台守护配置
│       └── com.paper-radar.local-run.plist # 可选本地备选定时推送配置
├── skills/
│   └── paper-radar/                # 仓库内置 Agent Skill 与原子脚本
└── docs/
    └── REDESIGN_PLAN.md            # 本文档（唯一实施基准）
```

---

## 7. 分阶段实施路线与验收标准

分 4 期推进，每期可独立测试上线，不中断现有飞书推送。

### Phase 1：核心引擎升级与状态解耦

- **实施内容**：
  1. `config.yaml` 新增 `domain`、`schedule.auto_lookback` 配置；解除 `signals.py`、`llm.py`、`score.py` 的 4 处领域硬编码；补齐越野词、4 本英文核心期刊、越野数据集与正种子。
  2. 修复 `models.py` 中文 `norm_title()`、`deepseek_search.py` 正式摘要覆盖优先级、`pdf.py` IEEE `stampPDF` 直链转换、四重去重与 LLM 评分范围校验。
  3. 重构 `store.py` 为 JSONL 持久层 + `.cache/` 缓存层，迁移现有 `data/state.sqlite`，同步更新 `.github/workflows/daily.yml`、`.github/workflows/feedback.yml` 和 `.github/scripts/commit-state.sh`。
- **验收标准**：
  - 原有全部 `pytest` 通过，新增覆盖越野防误杀（含 `quadruped` 对比）、中文标题去重、搜索摘要被正式摘要覆盖、IEEE `arnumber` 直链转换、JSONL 迁移无损的单元测试。
  - `python -m paper_radar run --dry-run` 端到端通过。

### Phase 2：本地 Zotero 同步、Citation Radar 与版本追踪

- **实施内容**：
  1. 实现 `local/zotero_sync.py`（`zotero.sqlite` 只读副本 + 本地 API 双通道），支持 `gitignore` 风格排除规则，导出 `data/zotero_manifest.json`。
  2. `pipeline.py` 与 `interests/zotero_source.py` 接入 `zotero_manifest.json`，同时实现无云同步下的 Zotero 去重与集合正种子导入。
  3. 新增 `paper_radar/sources/citations.py` 与 `weekly.py` 预印本转正检测，写入 `data/versions.json` 并在飞书卡片展示引用关系与转正提醒。
- **验收标准**：
  - 不配 Zotero 云端 API 时，CI 干跑能准确跳过本地 Zotero 已有中英文论文。
  - 用 `VLM-MPC`（`arXiv:2408.04821` / `10.1016/j.trc.2025.105487`）回归测试：能关联预印本与期刊版、召回正向引用（如 `VLM-CASE`、`VLM-UDMC`）、保留引用上下文且不重复推送。

### Phase 3：本机常驻 `localhost` 控制台与闭源下载队列

- **实施内容**：
  1. 实现 `local/fetch_pdf.py`（OA 瀑布流 + `nature-downloader` 闭源/知网路由规范 + PyMuPDF 校验）、`local/bib_export.py`（GB/T 7714 / BibTeX / RIS）、`local/eval_runner.py`。
  2. 实现 `local/server.py`（监听 `127.0.0.1:8765`、异步下载队列、定时刷新 Zotero 清单、Git 同步）和 `local/web/index.html` 全部 6 个页签。
  3. 提供 `local/launchd/com.paper-radar.console.plist` 安装脚本，实现开机静默常驻；支持 `--mode local` 备选推送。
- **验收标准**：
  - 云端 CI 跑完提交到 GitHub 后，本地控制台自动（或点一次“从 GitHub 更新”）即可同步展示完整日报卡片，与飞书内容一致，无 Git 合并冲突。
  - 打开 `http://127.0.0.1:8765` 可流畅完成：在卡片上直接下载 OA 论文和闭源论文（已落盘可直接打开 PDF）、可视化改配置并同步 cron、勾选 Zotero 文件夹并生成清单、对推送论文点 👍/👎、导出 GB/T 7714 与 `.ris`、一键跑回归自检、一键 push 到 GitHub。
  - 闭源下载队列实测通过 3 类样本：1 篇 arXiv/OA 论文、1 篇 IEEE 闭源论文、1 篇知网中文论文，均通过 PyMuPDF 校验并记录状态日志。

### Phase 4：仓库内置 Agent Skill 与中文期刊灰度验证

- **实施内容**：
  1. 落地 `skills/paper-radar/`（`SKILL.md` 及 4 个原子脚本），并软链或接入本机 Agent skills 目录。
  2. 在控制台开启 4～6 本国内核心期刊的 OpenAlex ISSN 与官方 RSS，观察 2～4 周的 `per_source` 召回数据，按实际覆盖率筛选长期保留列表。
- **验收标准**：
  - 新对话中 Agent 加载 `skills/paper-radar/SKILL.md`，不手写新脚本即可完成种子引用滚雪球、Zotero 排除表导出与批量 PDF 下载校验。

---

## 8. 参考资料与现有资源索引

后续实现只查本节与仓库源码，不再回翻历史零散对话。

### 8.1 开源项目与仓库关键源码

- 参考项目：`TideDra/zotero-arxiv-daily`：https://github.com/TideDra/zotero-arxiv-daily （借鉴点：Zotero 集合驱动兴趣、`gitignore` 风格集合排除规则；注意它本身是 Python + Actions 脚本，并非 Zotero 客户端插件）
- 仓库核心模块定位：
  - 配置与校验：[config.yaml](../config.yaml)、[paper_radar/config.py](../paper_radar/config.py)、[paper_radar/validate.py](../paper_radar/validate.py)
  - 模型与去重：[paper_radar/models.py](../paper_radar/models.py)、[paper_radar/dedup.py](../paper_radar/dedup.py)、[paper_radar/store.py](../paper_radar/store.py)
  - 检索与排序：[paper_radar/pipeline.py](../paper_radar/pipeline.py)、[paper_radar/rank/signals.py](../paper_radar/rank/signals.py)、[paper_radar/rank/llm.py](../paper_radar/rank/llm.py)、[paper_radar/rank/score.py](../paper_radar/rank/score.py)
  - 检索源与限速：[paper_radar/s2.py](../paper_radar/s2.py)、[paper_radar/sources/semantic_scholar.py](../paper_radar/sources/semantic_scholar.py)、[paper_radar/sources/openalex.py](../paper_radar/sources/openalex.py)、[paper_radar/sources/deepseek_search.py](../paper_radar/sources/deepseek_search.py)
  - PDF 与校园网访问：[paper_radar/pdf.py](../paper_radar/pdf.py)、[paper_radar/institution.py](../paper_radar/institution.py)、[paper_radar/push/feishu.py](../paper_radar/push/feishu.py)、[paper_radar/push/feishu_files.py](../paper_radar/push/feishu_files.py)
  - Zotero 与周报：[paper_radar/interests/zotero_source.py](../paper_radar/interests/zotero_source.py)、[paper_radar/weekly.py](../paper_radar/weekly.py)
  - CI 与状态提交：[.github/workflows/daily.yml](../.github/workflows/daily.yml)、[.github/workflows/feedback.yml](../.github/workflows/feedback.yml)、[.github/scripts/commit-state.sh](../.github/scripts/commit-state.sh)

### 8.2 外部 API 与协议文档

- Semantic Scholar Academic Graph & Recommendations API：https://api.semanticscholar.org/api-docs/ （正向引用 `GET /graph/v1/paper/{id}/citations`、反向参考 `/references`，含 `contexts`、`intents`、`isInfluential` 字段；全局限速 1 req/s）
- OpenAlex API：https://docs.openalex.org/ （按 ISSN 订阅期刊、`cites` 正向引用过滤、`referenced_works` 反向引用、`fulltext.search` 全文检索）
- Crossref REST API：https://api.crossref.org/ （`is-preprint-of` / `has-preprint` 版本关联、正式出版卷期页码与 DOI 核验）
- Unpaywall API：https://unpaywall.org/products/api （按裸 DOI 查全部 `oa_locations`）
- DeepSeek API（Chat 与 Search）：https://api-docs.deepseek.com/ （`need_content` 两级正文策略；注意区分搜索 `summary` 与学术库正式摘要）
- 飞书开放平台（Webhook 卡片与自建应用文件接口）：https://open.feishu.cn/document/
- 本地 Zotero 数据接口：默认数据库路径 `~/Zotero/zotero.sqlite`（只读拷贝防锁库）；Zotero 7/8 本地只读 HTTP API `http://127.0.0.1:23119/api/users/0/items` 与 `/collections`

### 8.3 本机已有 Skills 与实战下载经验

- **`nature-downloader`**（`~/.gemini/config/skills/nature-downloader/SKILL.md`）：复用其“中文直走 CNKI / 英文出版商 API → 合法 OA → 机构浏览器会话”路由、`~/.config/lit-dl/school.json` 校内入口配置思路、以及结构化状态码。
- **`paper-finder`**（`~/.gemini/config/plugins/scientific-literature/skills/paper_finder/SKILL.md`）：复用其批量 JSON 输入格式与 `logs.json` 留痕结构。
- **`nature-academic-search`**（`~/.gemini/config/skills/nature-academic-search/SKILL.md`）：常规多源临时检索与引文核对直接用它，不在本项目重复开发。
- **`nature-literature-pipeline`**（`~/.gemini/config/skills/nature-literature-pipeline/SKILL.md`）：借鉴其三重去重、评分上限校验与单源故障自动降级策略。
- **`ego-browser`**（`~/.gemini/config/skills/ego-browser/SKILL.md`）：本地复用校园网已登录浏览器会话的两个实测要点：
  - 知网详情页 `#pdfDown` 带 `target="_blank"`，点击前需先执行 `el.removeAttribute("target")` 在当前页触发下载。
  - IEEE 闭源论文通过 `doi.org/<doi>` 提取 `arnumber` 后，在已授权页面上下文请求 `https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=<arnumber>&ref=`，超时设为 60 秒。
- **`nature-paper-card` / `nature-paper-xray`**（`~/.gemini/config/skills/nature-paper-card/SKILL.md`、`~/.gemini/config/skills/nature-paper-xray/SKILL.md`）：单篇论文原文精读和公式拆解交给这两个 Skill，不并入 `paper-radar`。

### 8.4 关键回归测试用例（用于 `eval_set.json` 与单元测试）

- **版本关联与正向引用用例**：`VLM-MPC`（预印本 `arXiv:2408.04821` / `10.48550/arXiv.2408.04821` ↔ 正式版 `TRC 2026` `10.1016/j.trc.2025.105487`；已知正向引用 `VLM-CASE`、`VLM-UDMC`、`LVLM-MPC`，其中 `VLM-CASE` 将其作为实验基线）。
- **越野领域防误杀用例**：摘要同时包含非结构化越野地面车辆与 `legged / quadruped` 对比（如 `VLM-GroNav`），不应被 `_OFF_VEHICLE` 判为域外丢弃；纯足式或纯机械臂论文仍应被拒。
- **IEEE Hybrid OA 直链用例**：`arnumber=11373898`（IEEE RA-L 2026 混合开放获取，`https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=11373898&ref=` 可直接返回 `%PDF`）。
- **中文去重用例**：纯中文标题与中英混排标题（如《非结构化道路无人车运动控制研究》《基于 MPC 的无人车轨迹跟踪》）经 `norm_title()` 后保持可区分、不坍缩为空字符串。
