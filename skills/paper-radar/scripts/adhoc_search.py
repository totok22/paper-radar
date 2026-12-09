from contextlib import closing
import json
from pathlib import Path
import sys

from _workspace import context, dump, parser
from paper_radar.adhoc import run_adhoc_search
from paper_radar.state import atomic_write
from paper_radar.validate import ConfigError


def _load_params(args) -> dict:
    params = {}
    if args.params:
        data = json.loads(args.params.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise SystemExit("参数文件须为 JSON 对象")
        params = dict(data)
    if args.goal is not None:
        params["goal"] = args.goal
    if args.queries:
        params["queries"] = args.queries
    if args.preset is not None:
        params["preset"] = args.preset
    if args.days is not None:
        params["days"] = args.days
    if args.sources:
        params["sources"] = args.sources
    if args.seed_ids:
        params["seed_ids"] = args.seed_ids
    if args.journal_issns:
        params["journal_issns"] = args.journal_issns
    if args.journals:
        params["use_configured_journals"] = True
    if args.verify_status:
        params["verify_status"] = True
    if args.publication_tiers:
        params["publication_tiers"] = args.publication_tiers
    if args.top is not None:
        params["top_n"] = args.top
    if args.prompt is not None:
        params["custom_prompt"] = args.prompt
    if args.no_llm:
        params["use_llm"] = False
    if args.include_known:
        params["skip_dedup"] = True
    else:
        params.setdefault("skip_dedup", False)
    return params


def main():
    ap = parser("按研究目标、订阅期刊与个人排除库执行多源主动检索")
    ap.add_argument("goal", nargs="?", help="研究目标或检索主题描述")
    ap.add_argument("--params", type=Path, help="JSON 参数文件（可与命令行参数合并）")
    ap.add_argument("--query", action="append", dest="queries", help="显式检索式，可重复指定")
    ap.add_argument("--preset", choices=["latest", "survey", "seeds", "classic"], help="时间与排序预设")
    ap.add_argument("--days", type=int, help="覆盖回溯天数（0 表示不限）")
    ap.add_argument(
        "--source",
        nargs="+",
        dest="sources",
        choices=["arxiv", "openalex", "crossref", "semantic_scholar", "deepseek_search"],
        help="检索源列表",
    )
    ap.add_argument("--seed", action="append", dest="seed_ids", help="正种子 arXiv ID 或 DOI，可重复指定")
    ap.add_argument("--issn", action="append", dest="journal_issns", help="硬过滤期刊 ISSN，可重复指定")
    ap.add_argument("--journals", action="store_true", help="使用配置中的订阅期刊 ISSN 硬过滤")
    ap.add_argument("--verify-status", action="store_true", help="核验预印本转正状态")
    ap.add_argument(
        "--tier",
        action="append",
        dest="publication_tiers",
        choices=["published", "early_access", "accepted", "preprint"],
        help="保留的出版层级，可重复指定",
    )
    ap.add_argument("--top", type=int, help="返回论文上限（1-50，默认 20）")
    ap.add_argument("--prompt", help="补充范围或 LLM 精审说明")
    ap.add_argument("--no-llm", action="store_true", help="跳过 LLM 精审，仅使用向量与启发式排序")
    ap.add_argument("--include-known", action="store_true", help="保留历史已推送与 Zotero 已收论文（默认自动排除）")
    ap.add_argument("--out", type=Path, help="将完整检索结果写入 JSON 文件")
    args = ap.parse_args()
    params = _load_params(args)
    if not params.get("goal"):
        ap.error("请提供研究目标 goal 或在 --params 中指定")

    cfg, store = context(args.config)
    with closing(store):
        try:
            result = run_adhoc_search(
                cfg,
                params,
                store=store,
                log=lambda msg: print(msg, file=sys.stderr),
            )
        except ConfigError as exc:
            raise SystemExit(str(exc)) from exc

    if args.out:
        atomic_write(args.out, json.dumps(result, ensure_ascii=False, indent=2) + "\n")
        dump({"path": str(args.out), "stats": result["stats"]})
    else:
        dump(result)


if __name__ == "__main__":
    main()
