---
name: paper-radar
description: Search papers with workspace deduplication and journal filters, track citations and publication versions from DOI or arXiv seeds, exclude papers already in local Zotero, batch-download authorized article PDFs, and export verified bibliographic records. Use for 主动检索、顶刊过滤、Zotero 去重、引用滚雪球、预印本转正、批量下载与核验.
---

# Paper Radar

从仓库根目录运行脚本，使用该仓库的 Python 环境。命令中的 `$radar` 指 `skills/paper-radar/scripts`。本机 PDF 校验需安装 `requirements-local.txt`。若个人配置与历史数据放在独立工作空间目录，可在各命令后追加 `-c /path/to/config.yaml`。

| 任务 | 命令 |
| --- | --- |
| 按研究目标与订阅期刊主动检索 | `python "$radar/adhoc_search.py" "VLA autonomous driving" --journals --verify-status --out /tmp/search.json` |
| 按种子查正向引用与参考文献 | `python "$radar/cite_snowball.py" 2408.04821 --days 180` |
| 导出 Zotero 排除表 | `python "$radar/zotero_export.py" --out /tmp/zotero-exclude.json` |
| 批量下载论文正文 | `python "$radar/fetch_pdf.py" /tmp/search.json --out /path/to/downloads` |
| 核验并导出参考文献 | `python "$radar/verify_bib.py" /tmp/search.json --format ris` |

## 主动检索与参数说明

`adhoc_search.py` 复用本仓库多源检索、语义粗筛、LLM 精审（可用 `--no-llm` 跳过）与 MMR 多样性重排，默认自动排除历史已推送、本地 Zotero 清单与本地排除清单中的论文（加 `--include-known` 可保留已知文献）。

- `--preset`：`latest`（14 天）/ `survey`（默认，365 天）/ `seeds`（合并种子在 OpenAlex 的近期施引文献）/ `classic`（5 年并对高引加权），可用 `--days N` 覆盖天数（`0` 表示不限）。
- `--source`：可选 `arxiv`、`openalex`、`crossref`、`semantic_scholar`、`deepseek_search`。
- `--journals` / `--issn`：按配置中已订阅期刊或指定 ISSN 硬过滤（OpenAlex 无结果时自动回退 Crossref）。
- `--verify-status` 与 `--tier`：核验预印本转正状态，并按 `published`、`early_access`、`accepted`、`preprint` 过滤结果。
- 也可通过 `--params params.json` 传入完整 JSON 参数文件，并与命令行参数合并。

## 批量输入与输出核验

`fetch_pdf.py` 与 `verify_bib.py` 的输入可为论文条目数组（DOI、arXiv ID、完整题名或包含 `title`、`doi`、`arxiv_id`、`openalex_id` 的 JSON 对象），也可直接传入 `adhoc_search.py --out` 生成的检索结果 JSON。优先用持久标识。预印本转正核验同时覆盖期刊与会议正式版本。

下载结果见输出目录的 `logs.json`，先看 `status`，再使用通过首页匹配和 PDF 校验的文件，并可结合 `pdf_pub_status`（`published` / `early_access` / `preprint`）区分正式出版稿与预印本。校内直连支持自动识别 IEEE Xplore 文章页对应的 PDF 入口，机构路由复用本机配置的 nature-downloader（需另行安装）；遇到 `carsi_waiting_user` 时，用返回的入口完成认证后重试。正文下载范围为主论文 PDF。

Zotero 排除表只含公开文献标识、规范化标题哈希和用户映射的主题种子。结果用于本地排除或经用户操作同步到仓库。正向引用的上下文取自来源字段，缺失时只报告引用关系。

分工建议：常规跨库泛搜、MeSH 策略或引文核对使用 `nature-academic-search`；需要结合本地 Zotero/历史推送去重、订阅期刊 ISSN 硬过滤、种子扩张或本仓库重排打分时使用 `adhoc_search.py`。单篇精读交给 `nature-paper-card` 或 `nature-paper-xray`（以上外部 Skill 需在本机另行安装）。
