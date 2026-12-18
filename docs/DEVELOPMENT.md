# Paper Radar 开发与维护文档

本文档面向项目维护者、二次开发者以及通过命令行或脚本调用 Paper Radar 的用户。

## 仓库目录结构与模块职责

```
.
├── paper_radar/                 # 核心检索、排序、去重、推送与状态管理引擎
│   ├── cli.py                   # CLI 入口：ui / init / validate / run / feedback / recent / topics / weekly
│   ├── config.py                # 读取 config.yaml 与 .env，注入默认值并触发校验
│   ├── config_schema.py         # 配置默认值与历史字段别名归一化（如 top_k_llm -> top_k）
│   ├── validate.py              # 配置结构与字段合法性校验（ConfigError）
│   ├── pipeline.py              # 主调度流程：回溯窗口计算、多源召回、过滤、打分、推送与日志记录
│   ├── adhoc.py                 # 一次性主动检索流程（不写入长期订阅历史）
│   ├── dedup.py                 # 基于 arXiv ID / DOI / OpenAlex ID / 规范化标题与模糊相似度的去重
│   ├── domain.py                # 领域词表过滤与方向门槛正则检查
│   ├── models.py                # Paper 数据模型及 ID/标题规范化工具
│   ├── pdf.py                   # 推送卡片用开放获取 PDF 链接解析与校验
│   ├── s2.py                    # Semantic Scholar 全端点共用限速客户端（优先批量端点）
│   ├── state.py                 # 跨平台文件锁、原子写入与 JSON/JSONL 状态合并规则
│   ├── store.py                 # 持久状态读写（data/*.jsonl、versions.json）与 SQLite 缓存管理
│   ├── git_state.py             # 选择性同步状态文件与配置到 Git 远端（不动工作区其它代码）
│   ├── institution.py           # 校园网 WebVPN（AES-128-CFB）与 CARSI 访问链接生成
│   ├── weekly.py                # 按已推送历史生成并推送周报
│   ├── http.py / util.py        # 带重试与时限的 HTTP 封装与时间工具
│   ├── sources/                 # 数据源：arxiv / openalex / semantic_scholar / deepseek_search / rss / citations
│   ├── interests/               # 兴趣建模：config_source / feedback_source / zotero_source / seeds
│   ├── rank/                    # 预筛与排序：embed / signals / llm / score（MMR 重排）
│   └── push/                    # 投递与报告：feishu（卡片）/ feishu_files（应用上传）/ report（MD/HTML）
├── local/                       # 本机 Web 控制台后端、前端与系统自启脚本
│   ├── server.py                # 基于标准库 HTTPServer 的本机 API 与静态资源服务（127.0.0.1:8765）
│   ├── workspaces.py            # 多工作空间注册表（~/.paper-radar/workspaces.json）
│   ├── secrets_store.py         # 本地 .env 安全读写（0600 权限）与脱敏预览
│   ├── config_edit.py           # 保留注释与格式的 YAML 编辑保存（ruamel.yaml）
│   ├── zotero_sync.py           # 本机 Zotero Local API / SQLite 只读快照读取与脱敏清单导出
│   ├── fetch_pdf.py             # 本机 PDF 下载调度、文件校验与索引维护
│   ├── download_providers.py    # 可插拔下载通道：open_access / direct_http / nature_downloader
│   ├── adhoc_store.py           # 主动检索历史持久化（上限 200 条）与向长期方向/收件箱转换
│   ├── bib_export.py            # Crossref 文献核验与 RIS / BibTeX / GB/T 7714 导出
│   ├── eval_runner.py           # 离线规则自检（读取 data/eval_set.json）
│   ├── github_ci.py             # GitHub Actions 控制、Secrets 同步与仓库级 gh 账号令牌读取
│   ├── jobs.py                  # 后台任务队列与日志持久化（.cache/jobs.json）
│   ├── launcher.py              # 手动启动和登录自启共用的控制台启动与重启入口
│   ├── schedule_tick.py         # launchd 备选触发脚本，调用 /api/schedule/tick
│   ├── web/                     # 原生 ES Module 前端（index.html / app.js / pages_*.js / styles.css）
│   ├── launchd/                 # macOS launchd plist 与 install.py
│   ├── linux/                   # Ubuntu systemd --user service 与 install.py
│   └── windows/                 # Windows 任务计划安装与启动脚本 console.ps1
├── scripts/
│   ├── init_workspace.py        # 初始化干净配置与空历史（CLI `init` 与云端 `init.yml` 共用）
│   └── migrate_state.py         # 旧版 data/state.sqlite 向纯文本状态文件迁移脚本
├── deploy/
│   └── daily.template.yml       # 独立私有仓库调用 radar-reusable.yml 的工作流模板
├── .github/
│   ├── workflows/               # daily.yml / radar-reusable.yml / feedback.yml / init.yml / ci.yml
│   └── scripts/commit-state.sh  # 仅提交指定状态文件与报告的并发合并提交脚本
├── skills/paper-radar/          # Agent Skill（主动检索、引文滚雪球、Zotero 排除表、批量下载、文献核验）
├── tests/                       # 离线 pytest 单元测试套件
├── config.example.yaml          # 课题组默认配置
└── .env.example                 # 环境变量模板
```

---

## 命令行（CLI）参考

所有命令通过 `python -m paper_radar` 调用。全局参数支持放在子命令之前或之后：

- `-c, --config <path>`：指定配置文件路径（默认 `config.yaml`）。
- `-v, --verbose`：输出 `DEBUG` 级别日志。

### 子命令列表

| 子命令 | 常用参数 | 说明 |
|---|---|---|
| `ui` | — | 启动本机控制台 Web 服务（默认 `http://127.0.0.1:8765`） |
| `init` | `--force`、`--clean-reports`、`--local-only`、`--data-dir <dir>`、`--with-workflow` | 复制 `config.example.yaml` 并重置 `data/` 历史；`--data-dir` 可在独立目录初始化私有数据仓库（非 `--local-only` 时自动附带 `.gitignore` 与引用官方引擎的 `.github/workflows/daily.yml`）；`--local-only` 写入 `auto_pull: false` |
| `validate` | — | 加载并校验配置文件，输出告警信息、子方向数与当前 LLM 模型 |
| `run` | `--dry-run`、`--no-mark`、`--mode {ci,local}`、`--notify {auto,feishu,none}`、`--no-notify`、`--days N` | 执行一次检索、打分与投递流程。`--dry-run` 不发通知且不写推送历史；`--no-mark` 推送但不记入历史；`--no-notify` 优先于 `--notify`，与 `--notify none` 均表示仅写入本地收件箱；`--days` 覆盖 `lookback_days`（须 ≥ 1） |
| `feedback` | `{like,dislike} <target>`、`--topic <id>`、`--title <str>` | 提交点赞或点踩反馈；`<target>` 支持 paper key（如 `arxiv:2401.00001`）、arXiv ID、DOI 或标题片段 |
| `recent` | — | 列出最近推送的论文记录 |
| `topics` | — | 列出当前配置的各子方向及正/负种子计数 |
| `weekly` | `--dry-run`、`--days N` | 基于已推送历史生成周报（无 `FEISHU_WEBHOOK` 或指定 `--dry-run` 时只写报告文件） |

常用示例：

```bash
python -m paper_radar validate
python -m paper_radar run --dry-run --days 7
python -m paper_radar run --mode local --no-notify
python -m paper_radar feedback like arxiv:2401.00001 --topic main_topic_1
python -m paper_radar weekly --dry-run
```

---

## 核心流水线与 PDF 解析机制

### 1. 检索、过滤与重排（`paper_radar/pipeline.py`）

1. **计算回溯窗口**。新工作空间使用 `schedule.lookback_mode: adaptive`。首次采用 `schedule.first_lookback_days`，默认 14 天。后续按距上次成功检索的日历天数加 2 天，至少查 3 天。自动补查上限至少为 30 天，稀疏的自定义计划会按相邻的调度间隔扩大上限。试运行、失败、不写历史的运行和少于计划范围的单次覆盖均不推进自适应模式的起点。`--days` 优先于计划。旧配置继续使用 `auto_lookback` 和原有的最短、最长及重叠天数。运行记录保存基础日期范围和超出上限的天数。
2. **多源召回**：按 `sources` 配置依次从启用的数据源（`arxiv`、`openalex`、`journals`、`semantic_scholar`、`deepseek_search`、`rss`）拉取候选文献；若启用 `watchlist`，同步执行引文追踪与预印本转正检查。单个数据源失败时记录异常并继续其余数据源。
3. **去重与基础过滤**：通过 `dedup.py` 按 `arxiv_id`、`doi`、`openalex_id`、规范化标题（保留中文并兼容全角字符）及编辑相似度（`dedup_fuzzy`）与 `Store.seen_keys()` / `Store.seen_titles()` 去重，同时结合 `versions.json` 中的 arXiv/DOI 映射关联同一篇论文的不同版本；随后按 `zotero_manifest.json` 排除已收藏条目，并过滤摘要长度低于 `min_abstract_chars`（默认 80）的记录。
4. **领域过滤与预筛**：启用 `domain.enabled` 时按领域词表与方向门槛规则过滤；之后利用子方向描述及正/负种子向量做嵌入预筛（`embedding.provider: auto` 按远程嵌入 API → 本地 `BAAI/bge-small-en-v1.5` → TF-IDF 顺序回退）。
5. **LLM 精审与重排**：Top-K 候选交给 `LLMReviewer`（未配置 `LLM_API_KEY` 时回退启发式评分）输出相关度、新颖度、实验严谨度、中文 TL;DR 与推荐理由，叠加顶会、开源代码、引用数、Hugging Face、OpenReview 等信号加权后执行 MMR 多样性重排与方向保底分配。

### 2. 推送用 PDF 解析 vs 本机下载通道

- **推送卡片链接解析（`paper_radar/pdf.py`）**：仅对最终入选的论文解析开放获取链接，按顺序尝试：arXiv ID 规范路径 → Semantic Scholar `externalIds.ArXiv` / `openAccessPdf` → OpenAlex 位置 → Unpaywall → HAL / CORE / OpenAIRE → arXiv 标题检索 → DeepSeek 网页检索（仅当此前均未命中）。除规范 arXiv 与 HAL 仓储文件外，其余链接需通过 Range GET 校验响应以 `%PDF` 开头；遇到前端验证页时标记为未知而非失效。本模块不访问 Sci-Hub 或 LibGen。
- **本机全文下载（`local/download_providers.py`）**：面向控制台内「下载管理」与「论文收件箱」的本地下载请求，按 `local_downloads.providers` 配置顺序依次执行 `open_access` → `direct_http` → `nature_downloader`，每次尝试结果均记入任务 `attempts` 列表以便排查。

---

## 数据、状态与缓存文件

仓库将**跨端同步的持久状态**与**本机运行缓存**严格分离：

### 持久状态与配置文件（纳入 Git 管理）

| 文件 | 格式与职责 |
|---|---|
| `config.yaml` | 研究方向、数据源开关、排序参数、订阅周期与本机下载配置 |
| `data/pushed.jsonl` | 已推送论文历史及收件箱状态（含 `inbox_state`、`dedup_cleared`、`state_updated_at`） |
| `data/paper_deletions.json` | 论文标识的 SHA-256 指纹与删除时间。可从旧数据仓库缺省读取 |
| `data/feedback.jsonl` | 点赞（`1`）、点踩（`-1`）及撤销（`0`）事件流 |
| `data/runs.jsonl` | 每次运行的时间戳、运行模式、是否成功及各源召回统计 |
| `data/versions.json` | 追踪论文的 arXiv 预印本与正式出版 DOI 映射关系 |
| `data/zotero_manifest.json` | 本机 Zotero 导出的脱敏清单（仅含公开 ID、标题哈希与方向种子映射，不含集合名称、笔记和附件路径） |
| `data/eval_set.json` | 离线规则自检样例集（`{"cases": [...]}`） |
| `reports/` | 每日与每周生成的 `.md` / `.html` 报告 |

### 本机密钥、缓存与注册表（不纳入 Git）

| 文件或目录 | 用途 |
|---|---|
| `.env` | 本机环境变量与密钥（已列入 `.gitignore`，文件权限 `0600`） |
| `.cache/radar_cache.sqlite` | 外部 API 响应、嵌入向量、学者与引用追踪缓存（CI 中通过 `actions/cache` 缓存） |
| `.cache/console.json` | 本机界面偏好、GitHub 代理模式、仓库绑定账号、本机定时开关与 `auto_pull` 标记 |
| `.cache/read.json` | 旧版阅读标记，由兼容接口读取，在永久删除时清理 |
| `.cache/local_downloads.json` | 本地已下载 PDF 的文件索引与元数据 |
| `.cache/jobs.json` | 控制台后台任务队列记录 |
| `.cache/adhoc_searches/*.json` | 主动检索历史（最多保留最近 200 条） |
| `.cache/state.lock` / `.cache/console.lock` / `.cache/downloads.lock` | 并发写入互斥锁文件 |
| `.cache/launchd/` / `.cache/systemd/` | 本机自启服务标准输出与错误日志 |
| `~/.paper-radar/workspaces.json` | 全局多工作空间注册表（可通过环境变量 `PAPER_RADAR_WORKSPACES_FILE` 覆盖） |

### 并发写入与合并规则（`paper_radar/state.py` / `store.py` / `git_state.py`）

- **锁与原子写**：所有状态文件修改都在 `file_lock`（POSIX 下使用 `fcntl.flock`，Windows 下使用 `msvcrt.locking`）保护下执行，通过同目录临时文件写入 + `fsync` + `os.replace` 原子替换。
- **`pushed.jsonl` 合并**：按论文 `key` 分别维护论文内容（按 `pushed_at` 取较新记录）与收件箱状态字段（`inbox_state`、`dedup_cleared`、`state_updated_at`，按 `state_updated_at` 优先取较新状态），避免多端并发推送或归档相互覆盖。
- 永久删除先写入删除时间，再清理推荐和反馈。同一篇论文的精确标识及已知版本别名共用该时间。Git 同步先合并删除记录，再滤掉两端截至删除时的旧推荐和反馈。更晚的推荐可创建新记录。去重只读取仍有效的推荐历史。
- 收件箱接口兼容旧版移出状态。列表把这些记录归入已归档。归档和撤销请求携带状态版本，避免覆盖其他端更新的状态。
- **`feedback.jsonl` / `runs.jsonl` / `versions.json` 合并**：`feedback.jsonl` 按完整 JSON 序列化去重后按标准化 UTC 时间排序；`runs.jsonl` 按 `id` 去重；`versions.json` 按 `checked_at` 合并非空字段。
- **去重跳过规则**：`Store.seen_keys()` 与 `Store.seen_titles()` 会跳过 `dedup_cleared == True` 的条目，并在 `versions.json` 命中时同时加入对应 arXiv 与 DOI 键。
- **选择性 Git 同步**：`paper_radar.git_state` 在不更改用户工作区其它代码的前提下完成 `data/*.jsonl`、`versions.json`、`reports/` 与配置/清单的拉取和推送，并在检测到旧版 `data/state.sqlite` 时自动执行只读兼容迁移。

---

## GitHub Actions 工作流说明

| 工作流文件 | 触发方式 | 用途 |
|---|---|---|
| `.github/workflows/daily.yml` | `schedule`（默认 UTC `30 0 * * 1`）或 `workflow_dispatch` | 在主仓库或完整 Fork 仓库中直接运行 `paper_radar run --mode ci`，上传报告 Artifact 并调用 `commit-state.sh` 提交状态 |
| `.github/workflows/radar-reusable.yml` | `workflow_call` | 供独立私有仓库通过 `deploy/daily.template.yml` 远程引用：检出调用方配置与数据目录、检出 `_engine` 核心代码运行并把新状态写回调用方分支 |
| `.github/workflows/feedback.yml` | `workflow_dispatch` | 在 GitHub 网页或手机端手动触发 `like` / `dislike`，将事件提交到 `data/feedback.jsonl` |
| `.github/workflows/init.yml` | `workflow_dispatch`（需输入 `RESET`） | 纯云端用户 Fork 后用于重置 `config.yaml`、清空 `data/` 与 `reports/` |
| `.github/workflows/ci.yml` | `push` / `pull_request` | 在 `ubuntu-latest` 与 `windows-latest`（Python 3.12）运行 `pytest` |

### 发布稳定版与 Beta 版

更新 `paper_radar/__init__.py` 中的 `__version__`。将 [更新日志](../CHANGELOG.md) 中随版本交付的条目归入带日期的版本小节。运行测试并提交后，在仓库发布对应的 Git 标签和 GitHub Release，发布说明沿用更新日志中的版本条目。稳定版用 `v0.3.0` 一类的标签，Beta 版用 `v0.4.0-beta.1` 并勾选预发布。

控制台按 Git 标签检查版本。首次发布之前，可以在「GitHub 连接与多账号」使用「同步远端代码到本地」跟进分支提交。

云端部署可在 `deploy/daily.template.yml` 的 `uses` 和 `with.engine_ref` 中指定相同标签，同时锁定工作流和引擎代码。例如，将 `uses` 末尾改成 `@v0.3.0`，并在 `with` 下填 `engine_ref: v0.3.0`。需要跟随主分支时，两个引用都用 `main`。

### 隐私与安全注意事项

- 密钥均通过 `.env` 或 GitHub Secrets 注入，不要写入 `config.yaml` 或任何纳入 Git 的状态文件。
- 使用公开 Fork 时，仓库中的 `config.yaml`（研究方向与关键词）、`data/pushed.jsonl`（推送历史）、`data/feedback.jsonl` 与 `reports/` 均为公开可见；对方向或历史有隐私需求时请使用**私有仓库 + `deploy/daily.template.yml`**。
- `local/zotero_sync.py` 导出 `data/zotero_manifest.json` 时只保留公开文献标识、规范化标题哈希和主题种子列表，不写入本地集合名称、个人笔记或本地文件目录。

---

## 本地测试与开发规范

1. 安装完整开发依赖并运行测试套件：

```bash
pip install -r requirements-dev.txt
python -m pytest -q
```

2. `pytest.ini` 已默认配置 `testpaths = tests` 与 `addopts = -q`。所有测试均在离线条件下执行，不访问外部网络，覆盖配置归一化、去重、PDF 链接解析、Semantic Scholar 限速客户端、LLM 精审、飞书卡片渲染、Git 状态合并、本机控制台接口及三端自启脚本渲染。
3. 修改配置结构时，请同步更新 `paper_radar/config_schema.py` 的归一化逻辑与 `paper_radar/validate.py` 的校验规则，保持与旧版字段别名的向后兼容。
