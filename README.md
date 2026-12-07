# Paper Radar：全领域学术论文追踪与飞书推送雷达

[![daily](https://github.com/totok22/paper-radar/actions/workflows/daily.yml/badge.svg)](https://github.com/totok22/paper-radar/actions/workflows/daily.yml)
[![tests](https://github.com/totok22/paper-radar/actions/workflows/ci.yml/badge.svg)](https://github.com/totok22/paper-radar/actions/workflows/ci.yml)
![python](https://img.shields.io/badge/python-3.12-blue)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

> 面向任意研究方向的自动论文雷达（默认仓库含自动驾驶方向完整示例）：**多源召回 → 嵌入预筛 → LLM 精审与中文摘要 → 质量信号加权 → 飞书卡片推送 + 本机阅读控制台**。

支持 **macOS / Windows / Ubuntu**，并支持以下 **3 种使用模式**，按你的习惯任选其一：

| 使用模式 | 适合谁 | 本机需要装什么 |
|---|---|---|
| **模式 A：纯云端零安装** | 不想在本机装任何东西，只想浏览器改配置自动收飞书 | **什么都不用装**（只需 GitHub 账号 + 飞书群） |
| **模式 B：纯本地运行** | 不想用 GitHub Actions / `gh`，只在自己电脑跑 | Python 3.12+（支持 macOS / Windows / Ubuntu） |
| **模式 C：本地控制台 + 云端协同** | 云端无人值守定时推送，本机可视化配密钥、看日报、下 PDF、同步 Zotero | Python 3.12+、Git、可选 `gh` CLI |

---

## 快速开始

### 模式 A：纯云端零安装（浏览器 5 分钟跑起来）

1. **Fork 本仓库**到你自己的 GitHub 账号。
2. **开启工作流写权限**：进入你 Fork 的仓库 → **Settings → Actions → General → Workflow permissions** → 勾选 **Read and write permissions** → Save。
3. **一键清空作者历史并套用通用模板**（如你是其他研究领域）：
   - 打开 **Actions → `paper-radar init (纯云端初始化)` → Run workflow**，在输入框填入 `RESET` 并运行。
   - 完成后仓库会自动切换为干净的通用模板（`config.example.yaml`），清空作者的历史推送记录。
4. **添加云端密钥**：进入 **Settings → Secrets and variables → Actions → New repository secret**：
   - 推送必需：`FEISHU_WEBHOOK`、`FEISHU_SECRET`（获取方式见下方[飞书配置教程](#飞书机器人配置教程)）
   - 强烈推荐：`LLM_API_KEY`（推荐 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys)，不填也可运行但无中文摘要）
   - 其他可选 Key 见下方[环境变量与密钥一览](#环境变量与密钥一览)。
5. **在 GitHub 网页修改 `config.yaml`**：
   - 修改 `sources.arxiv.categories`（如 `cs.AI`、`cs.CL`、`cs.CV`、`cs.RO`）和 `topics` 为你的研究方向。
   - 定时周期在 `.github/workflows/daily.yml` 的 `schedule.cron` 中修改（默认 `30 0 * * 1` = 北京时间每周一 08:30；改为 `30 0 * * *` 即每天 08:30）。
6. **测试运行**：打开 **Actions → `paper-radar daily` → Run workflow**，`dry_run` 选 `true` 可试跑，`false` 立即推送飞书。

---

### 模式 B：纯本地运行（macOS / Windows / Ubuntu，不依赖 GitHub）

> 前置条件：**Python 3.12+**、**Git**（或直接下载本仓库 ZIP）。不需要 Fork，也不需要安装 GitHub CLI（`gh`）。

#### 1. 克隆并安装依赖

**macOS / Ubuntu：**
```bash
git clone https://github.com/totok22/paper-radar.git
cd paper-radar
# Ubuntu 如提示缺少 venv 模块，先执行：sudo apt update && sudo apt install -y python3-venv xdg-utils
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-local.txt
```

**Windows (PowerShell)：**
```powershell
git clone https://github.com/totok22/paper-radar.git
cd paper-radar
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-local.txt
```

#### 2. 初始化干净工作区（新用户强烈建议执行）

如果你不是做自动驾驶方向，或者不想看到作者的历史记录，运行一条命令即可重置为通用模板并关闭后台自动拉取上游 GitHub：

```bash
# macOS / Ubuntu
python -m paper_radar init --force --clean-reports --local-only

# Windows (PowerShell)
.\.venv\Scripts\python.exe -m paper_radar init --force --clean-reports --local-only
```

#### 3. 启动可视化控制台

```bash
# macOS / Ubuntu
python -m paper_radar ui

# Windows (PowerShell)
.\.venv\Scripts\python.exe -m paper_radar ui
```

浏览器打开 **[http://127.0.0.1:8765](http://127.0.0.1:8765)**：
1. 进入 **「方向与配置 → 飞书与密钥」**：可视化填写 `FEISHU_WEBHOOK`、`FEISHU_SECRET`（内附图文教程，点 **「发送测试消息到飞书」** 当场验证）以及 DeepSeek `LLM_API_KEY`，点击保存（写入本机 `.env`，绝不上传 Git）。
2. 在 **「方向与配置 → 研究子方向」** 添加你自己的研究主题，在 **「推送频率」** 选择北京时间周期（如每周一 08:30 或每天 08:30）。
3. 进入 **「运行与同步」**：点 **「试运行（不发飞书）」** 看结果，满意后点 **「正式运行」**，或点击 **「开启本机定时推送」** 自动定时运行。

> 三端开机自启脚本见 [本机操作说明](docs/LOCAL_CONSOLE.md)（macOS `launchd` / Windows 任务计划 `local/windows/console.ps1` / Ubuntu `systemd --user` `local/linux/install.py`）。

---

### 模式 C：本地控制台 + GitHub 云端协同

在模式 B 基础上，如果你 Fork 了仓库并希望 **GitHub 云端 24 小时定时推送 + 本机阅读/下 PDF/Zotero 去重**：
1. 安装 [GitHub CLI (`gh`)](https://cli.github.com/) 并运行 `gh auth login`。
2. 在本机控制台 **「方向与配置 → 飞书与密钥」** 填完密钥并保存后，点 **「一键同步到 GitHub 云端 Secrets」**。
3. 改完方向/Zotero 清单后，点右上角 **「推送配置到云端」**；看最新日报点 **「拉取云端日报」**。

---

## 飞书机器人配置教程

在本地控制台「方向与配置 → 飞书与密钥」页面已内置本图文教程和一键测试按钮：

1. 创建一个飞书群聊（也可以拉一个仅自己或课题组的群）。
2. 进入群聊 **群设置 → 群机器人 → 添加机器人 → 自定义机器人**。
3. 复制生成的 **Webhook 地址**，填为 `FEISHU_WEBHOOK`。
4. 在安全设置中开启 **签名校验**，复制签名密钥，填为 `FEISHU_SECRET`。

官方完整指南：[飞书开放平台 · 自定义机器人使用指南](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot?lang=zh-CN)

<p>
  <img src="https://sf3-cn.feishucdn.com/obj/open-platform-opendoc/6370938ba204435cf190a93a53bd4d83_GKfn5wQXke.png?height=1478&lazyload=true&maxWidth=600&width=2284" alt="添加飞书自定义机器人" width="48%">
  <img src="https://sf3-cn.feishucdn.com/obj/open-platform-opendoc/f18a644caf39b0ba7ad58a88758a6183_rkhZ9XrUTB.png?height=1130&lazyload=true&maxWidth=600&width=1648" alt="复制 Webhook 与签名密钥" width="48%">
</p>

---

## 环境变量与密钥一览

本地保存在 `.env`（`paper_radar` 会自动读取，无需手动 `export`，且 `.env` 已被 `.gitignore` 忽略）；云端保存在 GitHub 仓库的 **Settings → Secrets and variables → Actions**。模板见 [.env.example](.env.example)。

| 变量名 | 必需程度 | 说明与申请入口 |
|---|---|---|
| `FEISHU_WEBHOOK` | 推送飞书必需 | 飞书群自定义机器人 Webhook 地址 |
| `FEISHU_SECRET` | 推荐 | 飞书机器人签名校验密钥 |
| `LLM_API_KEY` | 强烈推荐 | 推荐 **[DeepSeek 开放平台](https://platform.deepseek.com/api_keys)**（也支持任意 OpenAI 兼容接口）；不填则退回启发式打分，无中文 TL;DR |
| `LLM_BASE_URL` | 可选 | 默认 `https://api.deepseek.com` |
| `LLM_MODEL` | 可选 | 默认 `deepseek-flash` |
| `EMBED_API_KEY` / `EMBED_BASE_URL` / `EMBED_MODEL` | 可选 | 嵌入模型（如 [硅基流动 SiliconFlow](https://cloud.siliconflow.cn/) `Qwen/Qwen3-Embedding-8B`）；不填自动退回本地 TF-IDF |
| `S2_API_KEY` | 推荐 | [Semantic Scholar API Key](https://www.semanticscholar.org/product/api#api-key-form)（避免匿名限速；全端点共用 1.1s 限速） |
| `OPENALEX_EMAIL` / `OPENALEX_API_KEY` | 可选 | [OpenAlex](https://openalex.org/settings/api) 礼貌池邮箱与 Key；邮箱同时用于 Unpaywall |
| `UNPAYWALL_EMAIL` | 可选 | 不填则复用 `OPENALEX_EMAIL` |
| `CORE_API_KEY` | 可选 | [CORE v3 API](https://core.ac.uk/services/api) 机构仓库检索；不填自动跳过 |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_RECEIVE_ID` / `FEISHU_RECEIVE_ID_TYPE` | 可选 | [飞书自建应用](https://open.feishu.cn/app)（四项齐全才会把 PDF 文件直接发进会话，缺任一项仅发卡片） |

---

## 架构与核心流程

```
sources/    arxiv · openalex · journals(ISSN) · semantic_scholar · deepseek_search · rss
s2.py       Semantic Scholar 全端点共用 1.1s 限速，优先 paper/batch、author/batch
interests/  config · feedback · zotero(可选) · seeds
rank/       embed(API → 本地模型 → TF-IDF，API 向量缓存) · signals · llm · score
pdf.py      arXiv PDF，以及 OpenAlex / Unpaywall / S2 / HAL / CORE / OpenAIRE 的开放获取 PDF
push/       飞书卡片（含 PDF 按钮）· 可选自建应用发送 PDF 文件 · Markdown/HTML 日报
local/      本机可视化控制台（阅读 / 下载 / Zotero / 引用追踪 / 配置与密钥管理 / 跨平台自启）
```

### 飞书卡片与自建应用发文件

每个大方向一张卡片（单条控制在约 18KB，低于自定义机器人 20KB 限制），含分数徽章、子方向、中文 TL;DR、推荐理由，以及 PDF / arXiv / DOI / 代码按钮。

PDF 链接仅对最终入选论文解析，顺序为：arXiv → S2 `externalIds.ArXiv` / `openAccessPdf` → OpenAlex → Unpaywall → HAL → CORE → OpenAIRE → arXiv 标题检索 → DeepSeek（仅当仍无 PDF）。非 arXiv 链接会校验 `%PDF` 字节头（HAL 机构门户校验路径形状）。

如需把 PDF 文件直接发进飞书群/私聊（自定义机器人不支持发文件）：
1. 在 [飞书开放平台](https://open.feishu.cn/app) 创建企业自建应用，复制 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。
2. 「添加应用能力」启用机器人，开通权限 `im:message`、`im:message:send_as_bot`、`im:resource` 并发布版本，将机器人拉进目标群。
3. 获取群 `chat_id`（`oc_...`，`FEISHU_RECEIVE_ID_TYPE=chat_id`）或个人 `open_id`（`FEISHU_RECEIVE_ID_TYPE=open_id`）填入 `FEISHU_RECEIVE_ID`。国际版 Lark 可设 `FEISHU_OPEN_BASE=https://open.larksuite.com`。

### 命令行用法

```bash
python -m paper_radar ui                          # 启动本地可视化控制台 (http://127.0.0.1:8765)
python -m paper_radar validate                    # 校验 config.yaml
python -m paper_radar run --dry-run               # 试运行（不发飞书、不写历史）
python -m paper_radar run --days 7                # 正式运行并回溯最近 7 天
python -m paper_radar feedback like arxiv:2401.00001
python -m paper_radar recent                      # 查看最近推送
python -m paper_radar weekly --dry-run            # 生成周报
python -m paper_radar init --force --clean-reports --local-only
```

### 打分与 DeepSeek 网页搜索

1. **召回**：arXiv + OpenAlex + 目标期刊 ISSN + Semantic Scholar 正/负种子推荐 + DeepSeek 网页搜索（可选）+ RSS（可选）。单源失败只记日志，不影响其他源。
2. **去重**：arXiv ID、DOI、OpenAlex ID 和规范化标题（保留中文，兼容全角字符）。
3. **领域过滤**：可在 `config.yaml` 的 `domain` 段配置对象词、排除词和方向门槛；通用模板默认关闭（`domain.enabled: false`），不限制研究学科。
4. **预筛与精审**：先按各子方向画像与正/负种子做嵌入打分并取最大值，Top-K 交由 LLM（默认 `deepseek-flash`）批量精审输出相关度、新颖性、实验严谨度、中文 TL;DR 与推荐理由，叠加顶会/代码/引用/HF/OpenReview 等质量信号后做 MMR 多样性重排。
5. **DeepSeek 网页搜索**（`sources.deepseek_search`，默认在通用模板中关闭）：复用 `LLM_API_KEY` 调用 DeepSeek Search API，按次计费，仅保留白名单学术站点并优先用学术库补全正式摘要。

---

## Zotero、专题调研与测试

- **Zotero 去重与种子**：控制台读取本机 Zotero 本地 API 或 `~/Zotero/zotero.sqlite` 只读快照，脱敏清单导出到 `data/zotero_manifest.json`（集合名、笔记与附件路径留在本地）。
- **Agent Skill**：仓库自带 [Paper Radar Skill](skills/paper-radar/SKILL.md)，支持引文滚雪球、参考文献核验、批量下载和 Zotero 导出。
- **运行测试**（不访问外网，已覆盖 Ubuntu 与 Windows CI）：

```bash
pip install -r requirements-dev.txt
python -m pytest -q
```

## License

MIT，见 [LICENSE](LICENSE)。
