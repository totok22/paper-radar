---
name: paper-radar
description: Track citations and publication versions from DOI or arXiv seeds, exclude papers already in local Zotero, batch-download authorized article PDFs, and export verified bibliographic records. Use for 引用滚雪球、预印本转正、Zotero 排除表、批量下载与核验.
---

# Paper Radar

从仓库根目录运行脚本，使用该仓库的 Python 环境。命令中的 `$radar` 指 `skills/paper-radar/scripts`。本机 PDF 校验需安装 `requirements-local.txt`。若个人配置与历史数据放在独立工作空间目录，可在各命令后追加 `-c /path/to/config.yaml`。

| 任务 | 命令 |
| --- | --- |
| 按种子查正向引用与参考文献 | `python "$radar/cite_snowball.py" 2408.04821 --days 180` |
| 导出 Zotero 排除表 | `python "$radar/zotero_export.py" --out /tmp/zotero-exclude.json` |
| 批量下载论文正文 | `python "$radar/fetch_pdf.py" papers.json --out /path/to/downloads` |
| 核验并导出参考文献 | `python "$radar/verify_bib.py" papers.json --format ris` |

批量输入是一组 DOI、arXiv ID、完整题名或包含 `title`、`doi`、`arxiv_id`、`openalex_id` 的 JSON 对象。优先用持久标识。预印本转正核验同时覆盖期刊与会议正式版本。

下载结果见输出目录的 `logs.json`，先看 `status`，再使用通过首页匹配和 PDF 校验的文件，并可结合 `pdf_pub_status`（`published` / `early_access` / `preprint`）区分正式出版稿与预印本。校内直连支持自动识别 IEEE Xplore 文章页对应的 PDF 入口，机构路由复用本机配置的 nature-downloader；遇到 `carsi_waiting_user` 时，用返回的入口完成认证后重试。正文下载范围为主论文 PDF。

Zotero 排除表只含公开文献标识、规范化标题哈希和用户映射的主题种子。结果用于本地排除或经用户操作同步到仓库。正向引用的上下文取自来源字段，缺失时只报告引用关系。

常规检索与引文核对可使用 nature-academic-search。单篇精读交给 nature-paper-card 或 nature-paper-xray。
