# Paper Radar

[![daily](https://github.com/totok22/paper-radar/actions/workflows/daily.yml/badge.svg)](https://github.com/totok22/paper-radar/actions/workflows/daily.yml)
[![tests](https://github.com/totok22/paper-radar/actions/workflows/ci.yml/badge.svg)](https://github.com/totok22/paper-radar/actions/workflows/ci.yml)
![python](https://img.shields.io/badge/python-3.12-blue)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

按自定义研究方向定时或按需检索最新学术论文的开源工具：支持本地网页阅读、PDF 下载与 Zotero 去重，也可通过飞书群消息推送中文摘要卡片。支持 **macOS / Windows / Ubuntu**，内置通用配置模板，不限学科领域。

## 选择你的使用方式

三种方式相互独立，按自己平时的阅读习惯选一种即可：

| 使用方式 | 适合谁 | 本机环境需求 | 上手方式 |
|---|---|---|---|
| **1. 纯云端定时** | 只在浏览器改配置、在飞书群收推送，不想在本机装软件 | 无（仅需 GitHub 账号与飞书群） | 新建私有仓库并复制两个模板文件 |
| **2. 云端定时 + 本机控制台** | 云端定时推送，同时在本机网页看收件箱、专题检索、下 PDF、管 Zotero | Python 3.12+、Git、可选 `gh` 命令行工具 | 克隆仓库并运行本机网页控制台 |
| **3. 纯本机使用** | 不用 GitHub 也不配置飞书，只在本机检索与阅读 | Python 3.12+ | 初始化纯本地模式后启动本机控制台 |

---

## 快速上手

克隆公开主分支后，可以直接使用 `config.yaml` 里的研究方向和检索设置。收件箱从空白开始。想从通用配置开始，可以使用 [config.example.yaml](config.example.yaml)。

### 方式 1：纯云端定时（无需在本机安装环境）

推荐新建一个**私有仓库**，在其中引用本仓库提供的 `Reusable Workflow`（可复用工作流：由 GitHub 自动拉取官方最新代码来运行，你的配置与历史数据保存在自己的私有仓库中，更新上游程序时通常不需要合并代码）。

1. **新建私有仓库**：在 GitHub 点击 **New repository**，勾选 **Private**，不要勾选 README 或其它模板文件。
2. **添加两个文件**（直接在 GitHub 网页点 **Add file → Create new file**）：
   - `config.yaml`：复制 [config.example.yaml](config.example.yaml) 的内容，按你的研究方向修改 `sources.arxiv.categories`（arXiv 学科分类）和 `topics`（研究子方向）。
   - `.github/workflows/daily.yml`：复制 [deploy/daily.template.yml](deploy/daily.template.yml) 的内容。如需固定程序版本，把 `@main` 和 `with.engine_ref` 都指向同一个 Git 标签或提交。
3. **开启工作流写入权限**：进入私有仓库 **Settings → Actions → General → Workflow permissions**，选择 **Read and write permissions** 并点击 **Save**（定时任务需要将运行记录和报告提交回你的仓库）。
4. **添加仓库密钥**：进入 **Settings → Secrets and variables → Actions → New repository secret**，按需添加：
   - 飞书推送必需：`FEISHU_WEBHOOK`、`FEISHU_SECRET`（获取步骤见下文「飞书推送配置」）。
   - 建议填写：`LLM_API_KEY`（如 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) Key；不填仍可运行，但退回启发式打分，不生成中文摘要）。
   - 可选云端 Zotero 去重：`ZOTERO_ID`、`ZOTERO_KEY`（仅需 Library 只读权限），同时在 `config.yaml` 中将 `zotero.enabled` 设为 `true`。
5. **试跑与调整周期**：进入仓库 **Actions → paper-radar daily → Run workflow**，`dry_run` 选 `true` 可先生成报告而不发送飞书。默认周期为每周一北京时间 08:30（UTC `30 0 * * 1`），修改 `.github/workflows/daily.yml` 的 `schedule.cron` 即可调整。

> 如果直接 Fork 本仓库，可以沿用默认研究方向。只有需要重置为通用配置并清空现有记录时，才运行 `paper-radar init (纯云端初始化)` 并输入 `RESET`。公开 Fork 中提交的配置和历史记录对外可见。

### 方式 2：云端定时 + 本机控制台（推荐：程序与数据双仓分离）

由 GitHub Actions 在云端定时检索并推送，需要阅读历史、主动检索、下载 PDF 或同步本机 Zotero 时再打开本地网页控制台。

推荐使用**程序仓库 + 私有数据仓库**分离的方案：你的配置与历史保存在独立私有仓库中，**云端定时会自动使用最新上游引擎，本机控制台也能在「版本与更新」中直接一键更新程序且不与个人数据冲突**。

1. **准备两个本地目录**：
   - **程序仓库**：直接克隆本官方仓库（不要把个人配置提交到这里）。
   - **个人数据私有仓库**：在 GitHub 新建一个空白 **Private** 仓库（例如 `paper-radar-data`），在仓库 **Settings → Actions → General → Workflow permissions** 中开启 **Read and write permissions**，然后克隆到本地（例如 `../paper-radar-data`）。
2. **安装程序并初始化独立数据仓库**（Windows 使用 `py -3.12 -m local.installer` 与 `.\.venv\Scripts\python.exe`）：

```bash
git clone https://github.com/totok22/paper-radar.git
git clone <你的私有数据仓库地址> paper-radar-data
cd paper-radar
python3 -m local.installer
.venv/bin/python -m paper_radar init --data-dir ../paper-radar-data
```

该命令会在 `../paper-radar-data` 生成通用配置、空的历史记录、`.gitignore` 和云端工作流。如果想沿用公开仓库的研究方向，把公开仓库的 `config.yaml` 复制过去。推送到私有数据仓库后，用该配置启动控制台。

```bash
cd ../paper-radar-data && git add . && git commit -m "init paper-radar data" && git push
cd ../paper-radar && .venv/bin/python -m paper_radar -c ../paper-radar-data/config.yaml ui
```

3. **填写密钥与研究方向**：浏览器打开 [http://127.0.0.1:8765](http://127.0.0.1:8765)。
   - 在 **系统设置 → 密钥与通知** 填入飞书与大模型密钥，点击「发送测试消息」确认飞书可用，再点击「保存全部到本地 .env」和「一键同步到 GitHub Secrets」。
   - 在 **研究方向** 编辑子方向、正负种子与检索源。
4. **绑定账号（如本机有多个 GitHub 账号）**：在 **系统设置 → GitHub 连接与多账号** 为当前数据仓库选择要使用的 `gh` 账号（不影响终端其它仓库的登录状态）。
5. **日常同步与程序更新**：
   - 同步数据：点击顶部工具栏的 **「拉取云端」** 合并云端定时生成的日报和记录；修改配置或 Zotero 清单后，点击 **「推送配置」** 同步到你的私有数据仓库。
   - 更新程序：上游发布新版本后，进入 **系统设置 → 版本与更新** 点击 **「一键更新」** 并重启控制台即可。

> 若此前已直接 Fork 整仓并将个人数据提交在 Fork 分支中，可给本地仓库添加上游远端（`git remote add upstream https://github.com/totok22/paper-radar.git`），控制台会优先从 `upstream` 检查新版本；因个人数据提交可能导致分支分叉，升级前需先在 GitHub 点 **Sync fork** 或本地合并 `upstream`，也建议逐步迁移到上述双仓模式。

### 方式 3：纯本机使用（不依赖 GitHub 与飞书）

适合不连接 GitHub、也不发送飞书通知，全部在本机完成检索、阅读和文件管理的用法。

1. **安装依赖并初始化纯本地模式**（下载或克隆仓库后在根目录执行）：

```bash
# macOS / Ubuntu
python3 -m local.installer
.venv/bin/python -m paper_radar init --local-only
.venv/bin/python -m paper_radar ui
```

```powershell
# Windows (PowerShell)
py -3.12 -m local.installer
.\.venv\Scripts\python.exe -m paper_radar init --local-only
.\.venv\Scripts\python.exe -m paper_radar ui
```

`--local-only` 会关闭后台自动拉取 GitHub，并保留现有 `config.yaml`。

2. **配置模型（可选）与方向**：打开 [http://127.0.0.1:8765](http://127.0.0.1:8765)，在 **系统设置 → 密钥与通知** 按需填写 `LLM_API_KEY`（不配置飞书也能在本地运行并查看结果），在 **研究方向** 填写需要追踪的主题。
3. **运行并查看结果**：进入 **运行与计划 → 本地运行**，将投递方式选为「仅写入收件箱（不发飞书）」，点击「立即运行」或「开启本机定时」。检索结果直接进入 **论文收件箱**。

---

## 常用功能简介

各功能的详细界面说明见 [本机控制台使用手册](docs/LOCAL_CONSOLE.md)。

- **收件箱阅读与清理**：提供「收件箱 / 已归档 / 全部」三种视图和「紧凑 / 适中」两种列表密度，支持快捷键 `/` 搜索与 `Shift` 区间勾选；归档或移出收件箱只改变列表显示状态，论文仍保留在去重历史中，只有单独点击「允许重推」才会清除该篇的去重记录。
- **主动检索**：在「主动检索」页可针对临时课题输入研究目标、时间范围和种子论文执行单次调研，不会改动长期订阅配置；结果保存在本地历史，可按需加入收件箱或一键转为长期子方向。
- **Zotero 去重与种子**：控制台可直接读取本机 Zotero 库（导出仅含公开文献标识、规范化标题哈希和主题映射的脱敏清单 `data/zotero_manifest.json`），云端运行时也可使用 `Zotero Web API`（Zotero 官方提供的在线库读取接口）；每个集合可独立设置「用于去重」与「兴趣来源（正种子 / 负种子 / 不参与）」。
- **PDF 下载**：本机下载按 `open_access`（arXiv、OpenAlex、Unpaywall 等开放获取）→ `direct_http`（本机网络直连出版商页面）→ `nature_downloader`（可选脚本通道）的顺序尝试；前两步不依赖浏览器插件或 Node.js。开启 `institution.enabled: true` 后，闭源论文条目会额外显示校园网 WebVPN / CARSI 手动访问入口。
- **飞书推送配置**：通过群自定义机器人 `Webhook`（用于接收外部推送消息的回调地址）发送分方向摘要卡片，可在 `config.yaml` 中设置 `feishu.skip_if_empty: true` 在无新论文时跳过通知。按以下步骤即可获取推送参数（控制台「系统设置 → 密钥与通知」内也附有图文步骤）：
  1. 在目标飞书群（单人建群或课题组群均可）打开 **群设置 → 群机器人 → 添加机器人 → 自定义机器人**。
  2. 复制生成的 Webhook 地址，保存为 `FEISHU_WEBHOOK`。
  3. 在机器人安全设置中勾选 **签名校验**，复制密钥保存为 `FEISHU_SECRET`。
  4. 如需自动将 PDF 文件直接上传到飞书会话，再按高级选项补充飞书自建应用的 `FEISHU_APP_ID` 等四项参数。

---

## 常用配置与环境变量速查

本机环境变量保存于仓库根目录的 `.env`（`.env` 已列入 `.gitignore`，默认不随仓库提交，模板见 [.env.example](.env.example)）；云端运行时存放于仓库 **Settings → Secrets and variables → Actions**。

| 变量名 | 用途说明 | 适用场景 |
|---|---|---|
| `FEISHU_WEBHOOK` / `FEISHU_SECRET` | 飞书群自定义机器人回调地址与签名校验密钥 | 需要飞书卡片推送时必填 |
| `LLM_API_KEY` | 大模型接口密钥（推荐 [DeepSeek](https://platform.deepseek.com/api_keys)，兼容 OpenAI 格式） | 推荐填写；不填退回启发式打分，无中文摘要 |
| `LLM_BASE_URL` / `LLM_MODEL` | 大模型接口地址与模型名，默认 `https://api.deepseek.com` 与 `deepseek-flash` | 使用其他兼容接口或模型时填写 |
| `EMBED_API_KEY` / `EMBED_BASE_URL` / `EMBED_MODEL` | 向量嵌入模型配置（如硅基流动 `Qwen/Qwen3-Embedding-8B`） | 可选；不填自动回退本地模型或 TF-IDF |
| `S2_API_KEY` | [Semantic Scholar](https://www.semanticscholar.org/product/api#api-key-form) API 密钥 | 可选；用于减少公共接口限速 |
| `OPENALEX_EMAIL` / `OPENALEX_API_KEY` / `UNPAYWALL_EMAIL` | OpenAlex 与 Unpaywall 请求邮箱及可选密钥（`UNPAYWALL_EMAIL` 留空会复用 `OPENALEX_EMAIL`） | 可选。OpenAlex 匿名请求共享网络额度，密钥提供独立额度并支持游标翻页。[官方说明](https://help.openalex.org/api/authentication/) |
| `CORE_API_KEY` | [CORE v3](https://core.ac.uk/services/api) 机构仓储检索密钥 | 可选；用于补充开放获取 PDF 源 |
| `ZOTERO_ID` / `ZOTERO_KEY` | [Zotero Web API](https://www.zotero.org/settings/keys/new) 用户数字 ID 与只读密钥 | 可选；仅云端读取 Zotero 时需要，同时需设 `zotero.enabled: true` |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_RECEIVE_ID` / `FEISHU_RECEIVE_ID_TYPE` | 飞书自建应用凭证与接收方 ID（`chat_id` 或 `open_id`） | 可选；仅需向飞书直接发送 PDF 文件时填写 |

日常订阅规则均保存在 `config.yaml`（字段参考 [config.example.yaml](config.example.yaml)），常用修改项包括 `topics`（研究子方向）、`sources.arxiv.categories`（arXiv 分类）、`schedule.cron`（UTC 运行周期）、`zotero.enabled` 与 `institution.enabled`。

---

## 更多文档

- [设计与工作原理（docs/DESIGN.md）](docs/DESIGN.md)：核心引擎与本机控制台的分工、论文检索与多级排序漏斗、兴趣画像与大模型协作逻辑、去重与 PDF 获取设计。
- [更新日志](CHANGELOG.md)。了解新增功能、界面变化与升级注意事项。
- [本机控制台使用手册（docs/LOCAL_CONSOLE.md）](docs/LOCAL_CONSOLE.md)：三端自启脚本、各页面详细操作、操作语义表、下载通道、多工作空间与常见排查。
- [开发与维护文档（docs/DEVELOPMENT.md）](docs/DEVELOPMENT.md)：仓库结构、CLI 命令行参数、状态文件与并发合并机制、GitHub 工作流与 `pytest` 测试说明。

License：[MIT](LICENSE)
