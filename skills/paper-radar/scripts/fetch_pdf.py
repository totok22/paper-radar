from contextlib import closing
from pathlib import Path

from _workspace import context, dump, parser, rows
from local.fetch_pdf import Fetcher, from_history, resolve_target


def main():
    ap = parser("批量下载并校验主论文 PDF")
    ap.add_argument("input", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    cfg, store = context(args.config)
    result = []
    with closing(store):
        fetcher = Fetcher(cfg, store, args.out)
        for row in rows(args.input):
            try:
                known = store.find_pushed(row) if isinstance(row, str) else []
                if known and known[0]["key"] == row:
                    paper = from_history(known[0])
                else:
                    paper = resolve_target(cfg, row)
                result.append(fetcher.fetch(paper, target=row if isinstance(row, str) else paper.key))
            except (RuntimeError, ValueError, OSError) as exc:
                failed = {"target": row, "status": "failed", "reason": str(exc)}
                fetcher.record(failed)
                result.append(failed)
    dump(result)


if __name__ == "__main__":
    main()
