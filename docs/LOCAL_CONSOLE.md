# Paper Radar 本机控制台操作说明

本机控制台是一个仅监听 `127.0.0.1:8765` 的本地 Web 应用，支持 **macOS / Windows / Ubuntu**，既可以**纯本地独立运行**（不依赖 GitHub Actions / `gh`），也可以与 **GitHub 云端定时推送**双向协同。

## 前置条件

| 依赖 | 必需程度 | 说明 |
|---|---|---|
| Python 3.12+ | 必需 | 运行控制台与雷达核心 |
| Git | 推荐 | 克隆仓库与云端同步（纯本地下载 ZIP 也可运行） |
| GitHub CLI (`gh`) | 可选 | 仅用于网页控制 GitHub Actions 和一键同步 GitHub Secrets；纯本地使用无需安装 |
| Zotero 7 / 8 | 可选 | 本地文献去重、集合映射和 RIS 导出 |
| Node.js + `nature-downloader` | 可选 | 校园网授权全文下载 |

## 启动方式（三端通用）

### macOS

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-local.txt
python -m paper_radar ui
```

登录自启（`launchd`）：

```bash
.venv/bin/python -m local.launchd.install
# 卸载：.venv/bin/python -m local.launchd.install --uninstall
```

### Windows (PowerShell)

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-local.txt
.\.venv\Scripts\python.exe -m paper_radar ui
```

登录自启（Windows 任务计划）：先关闭手动运行的实例，再运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\local\windows\console.ps1 -Install
# 卸载：powershell -ExecutionPolicy Bypass -File .\local\windows\console.ps1 -Uninstall
```

### Ubuntu / Linux

```bash
sudo apt update && sudo apt install -y python3-venv xdg-utils
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-local.txt
python -m paper_radar ui
```

登录自启（`systemd --user`）：

```bash
.venv/bin/python -m local.linux.install
# 查看日志：journalctl --user -u paper-radar-console -f
# 卸载：.venv/bin/python -m local.linux.install --uninstall
```

启动后在浏览器打开 **[http://127.0.0.1:8765](http://127.0.0.1:8765)**。

## 首次上手（新用户 / 非自动驾驶领域）

如果你刚克隆仓库准备用于自己的研究领域，先执行初始化清空作者历史并切换为通用模板：

```bash
# 纯本地模式（关闭后台自动拉取 GitHub）
python -m paper_radar init --force --clean-reports --local-only

# 本地 + 自己 Fork 的云端协同模式
python -m paper_radar init --force --clean-reports
```

然后打开控制台 **「方向与配置 → 飞书与密钥」**：
1. 查看「环境与前置检查」确认本机就绪状态。
2. 展开内置图文教程，按 4 步获取飞书 `FEISHU_WEBHOOK` 和 `FEISHU_SECRET`，填写保存后点 **「发送测试消息到飞书」** 验证。
3. 填写 `LLM_API_KEY`（推荐 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys)）及其他可选 API Key，点击 **「保存全部到本地 .env」**。
4. 如需云端推送且已登录 `gh`，点击 **「一键同步到 GitHub 云端 Secrets」**。

> `.env` 已被 `.gitignore` 忽略，且按 `0600` 权限保存在本机，绝不会随配置推送到 Git。

## 日常操作

| 操作 | 入口和结果 |
|---|---|
| 配置飞书与密钥 | 在「方向与配置 → 飞书与密钥」可视化填写并保存到 `.env`，支持飞书测试发信与一键同步到 GitHub Secrets。 |
| 阅读报告 | 在「日报阅读」选最新一期、最近一周或指定日期，可按方向/关键词筛选，按 `/` 进入搜索框。 |
| 下载全文 | 从论文条目添加，或在「下载队列」批量粘贴 DOI、arXiv ID 或题名；打开/定位文件自动适配 macOS Finder、Windows 资源管理器和 Ubuntu `xdg-open`。 |
| 导入 Zotero | 勾选文献导出 RIS；在「Zotero 同步」勾选排除集合或映射为子方向正种子。 |
| 修改推送频率 | 在「方向与配置 → 推送频率」或「运行与同步 → 云端推送」直接按**北京时间**选择频率与时间（底层自动换算 UTC cron）。 |
| 纯本地定时运行 | 在「运行与同步 → 本地运行」点击「开启本机定时推送」，并在「本地仓库与连接」按需关闭「后台自动拉取 GitHub 日报」。 |
| 规则自检 | 在「运行与同步 → 配置自检」点击「编辑自检样例」替换为你自己领域的正/反例，改完过滤规则后点「运行规则自检」离线验证。 |
| 同步云端数据 | 右上角「拉取云端日报」合并推送、反馈、版本和运行记录（不动本地代码）；「推送配置到云端」推送 `config.yaml`、Zotero 清单和反馈；「同步远端代码到本地」执行 `git fast-forward`。 |

## 状态文件与缓存

| 文件 | 用途 | 是否进 Git |
|---|---|---|
| `.env` | 本机飞书 Webhook/Secret、LLM 与数据源 API Key | **否**（已忽略） |
| `data/pushed.jsonl` | 推送历史和卡片字段 | 是 |
| `data/feedback.jsonl` | 点赞、点踩和撤销事件 | 是 |
| `data/versions.json` | arXiv 与正式出版 DOI 映射 | 是 |
| `data/runs.jsonl` | 运行模式、状态和各源召回统计 | 是 |
| `data/zotero_manifest.json` | 脱敏后的 Zotero 去重标识与种子 | 是 |
| `data/eval_set.json` | 离线规则自检样例 | 是 |
| `.cache/radar_cache.sqlite` | API 响应、嵌入向量与本机追踪缓存 | **否**（已忽略） |
| `.cache/console.json` | 本机代理、定时开关、纯本地模式等控制台选项 | **否**（已忽略） |

## 校园网下载（可选）

公开 PDF 先走雷达自带的 OA 链路。需要校内权限时，控制台调用本机 `nature-downloader`（默认 `~/.agents/skills/nature-downloader/scripts/batch_download.mjs`，可用 `PAPER_RADAR_DOWNLOADER` 和 `PAPER_RADAR_NODE` 指定路径）。

## 云端推送和代理

在「运行与同步 → 云端推送」中可直接启停 GitHub Actions 工作流、立即触发推送、按北京时间修改周期（需本机安装 `gh` 并执行 `gh auth login`）。纯本地使用时无需登录 `gh`。

网络受限时，可在「本地仓库与连接 → GitHub 代理」填写本机端口（如 `7890`）或 HTTP(S) 代理地址，仅作用于控制台发出的 GitHub 请求。
