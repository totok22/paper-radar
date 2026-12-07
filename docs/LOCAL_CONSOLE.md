# Paper Radar 本机控制台

## 启动

在仓库根目录执行以下命令。控制台地址为 [127.0.0.1:8765](http://127.0.0.1:8765)。

```bash
.venv/bin/python -m pip install -r requirements-local.txt
.venv/bin/python -m paper_radar ui
```

macOS 上可安装登录项。安装前先停止手动运行的控制台，让出端口。

```bash
.venv/bin/python local/launchd/install.py
launchctl print "gui/$(id -u)/com.paper-radar.console"
```

安装程序使用当前 Python 环境和仓库绝对路径。日志写入 `.cache/launchd/`。卸载时运行同一脚本并加 `--uninstall`。本地运行使用进程环境变量，后台进程的变量可由用户 LaunchAgent 环境提供。密钥和 Webhook 地址留在本机环境。

## 日常操作

| 操作 | 入口和结果 |
| --- | --- |
| 阅读报告 | 在“日报阅读”选最新一期、最近一周或指定日期。可搜索题名、作者和标识，按 `/` 进入搜索框。 |
| 下载全文 | 从论文条目添加，或在“下载队列”每行粘贴一个 DOI、arXiv ID 或题名。以“已下载”为准。认证完成后可在原任务处重试。 |
| 导入 Zotero | 勾选文献并导出 RIS。后台下载完成后也可从队列导出。配置的 `local_downloads.dir` 留空时，PDF 保存到 `.cache/downloads/`。 |
| 同步 Zotero | 在“Zotero 同步”勾选要排除的集合，或把集合映射到子方向。保存会在本机生成清单。点击右上角“推送配置到云端”后，云端任务可读取。 |
| 修改推送频率 | 在“方向与配置”编辑 UTC cron。保存同时更新 `config.yaml` 和 `daily.yml`。推送配置到云端后，默认分支的工作流使用新频率。 |
| 试运行和备选推送 | 在“运行与同步”试运行、查看日志并运行配置回归测试。本机正式推送需要设置 `FEISHU_WEBHOOK`。 |
| 更新历史与代码 | 右上角“拉取云端日报”合并推送、反馈、版本和运行记录（不动本地代码）；“运行与同步”中的“同步远端代码到本地”执行 fast-forward，遇到本地代码冲突时保留工作区并显示 Git 错误。 |

备选定时运行默认关闭。开启后，控制台在 UTC cron 时刻过 90 分钟后检查云端记录。若该时段已有成功的云端运行，控制台跳过本地推送。备选时段最长保留 4 小时，需本机保持运行。

## 校园网下载

公开 PDF 先走雷达自己的获取流程。需要校内权限时，控制台调用本机的 nature-downloader。默认脚本位于 `~/.agents/skills/nature-downloader/scripts/batch_download.mjs`。可用 `PAPER_RADAR_DOWNLOADER` 和 `PAPER_RADAR_NODE` 指定脚本和 Node.js。

IEEE、ScienceDirect 和知网沿用下载器配置的出版商凭证或已登录的浏览器。验证页交给用户处理。PDF 校验检查文件头、页数和首页身份。已核验的正式版本题名也可用于匹配预印本。失败原因和重试入口在下载队列，校验结果写入下载目录的 `logs.json`。

## 状态文件

| 文件 | 用途 |
| --- | --- |
| `data/pushed.jsonl` | 推送历史和卡片字段 |
| `data/feedback.jsonl` | 点赞、点踩和撤销事件 |
| `data/versions.json` | arXiv 与正式出版 DOI 的映射 |
| `data/runs.jsonl` | 运行模式、是否预演、状态和各源召回数量 |
| `data/zotero_manifest.json` | 本机导出的公开论文标识、标题哈希及映射后的主题种子 |
| `.cache/radar_cache.sqlite` | API 响应和本机追踪缓存 |
| `.cache/local_downloads.json` | 已验证 PDF 的本机路径、页数和 SHA-256 |

控制台优先读取 Zotero 本地 API，失败后读取 SQLite 快照。自定义数据库可以设置 `zotero.db_path`。集合名、笔记和附件路径留在本机。Git 记录保留标题哈希用于无 DOI 论文去重。使用清单同步前，可直接查看将要发布的 JSON。

旧库仍可执行以下迁移命令。脚本读取原库，已迁移的记录按键和时间合并。

```bash
.venv/bin/python -m scripts.migrate_state data/state.sqlite
```

## 验证入口

```bash
.venv/bin/python -m pytest -q
.venv/bin/python -m paper_radar run --dry-run
```

云端和本地可同时写文本状态。冲突时按记录身份及时间合并。推送本机配置遇到真实的 YAML 冲突时，任务会给出文件名，解决冲突后可重试。

参考 [改版计划](REDESIGN_PLAN.md) 和 [Agent Skill](../skills/paper-radar/SKILL.md)。

## Windows

在仓库根目录打开 PowerShell。安装 Python 3.12 和 Git，接着创建环境并启动。

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-local.txt
.\.venv\Scripts\python.exe -m paper_radar ui
```

控制台地址仍是 [127.0.0.1:8765](http://127.0.0.1:8765)。在论文条目点“定位”，资源管理器会选中下载的文件。

如需登录后自动启动，先关闭手动运行的实例，再在仓库根目录运行下面的命令。

```powershell
powershell -ExecutionPolicy Bypass -File .\local\windows\console.ps1 -Install
```

用 `-Uninstall` 删除该登录任务。

## 云端推送和代理

在“运行与同步”查看 GitHub 默认分支上的“云端推送”。启用、暂停和立即推送需要安装 GitHub CLI 并运行 `gh auth login`。暂停后，新的工作流触发会停止，已经开始的运行会继续。

周期支持每天、工作日、每周一和自定义 UTC cron。保存只更新默认分支的日报周期和对应配置。本机备选周期仍由“方向与配置”管理。

在“运行与同步”的“GitHub 代理”中填写本机端口或 HTTP(S) 代理地址。例如 `7890` 等同于 `http://127.0.0.1:7890`。设置保存在本机 `.cache/console.json`，用于控制台发出的 GitHub 拉取、推送和 Actions 请求。授权下载、文献数据库和飞书沿用各自的连接设置。

点击“拉取云端日报”时，控制台会合并新版文本记录。远端仍有旧版 SQLite 时，控制台也会读取其中的推送、反馈和运行记录。
