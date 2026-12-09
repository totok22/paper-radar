from contextlib import closing
from datetime import date, timedelta

from _workspace import context, dump, parser
from paper_radar.sources.citations import citation_papers, find_version, paper_entry


def main():
    ap = parser("按种子查询正向引用、参考文献与正式版")
    ap.add_argument("seeds", nargs="+")
    ap.add_argument("--days", type=int, default=180)
    ap.add_argument("--direction", choices=["forward", "backward", "both"], default="both")
    args = ap.parse_args()
    cfg, store = context(args.config)
    since = (date.today() - timedelta(days=args.days)).isoformat()
    output = []
    with closing(store):
        versions = store.versions()
        for target in args.seeds:
            entry = paper_entry(target)
            version = versions.get(entry.get("arxiv_id")) or find_version(cfg, entry)
            row = {"seed": entry, "version": version}
            for direction, relation in (("forward", "citations"), ("backward", "references")):
                if args.direction not in {direction, "both"}:
                    continue
                group = citation_papers(cfg, entry, version, since=since if direction == "forward" else "",
                                        relation=relation)
                row[direction] = [{"key": p.key, "title": p.title, "doi": p.doi, "arxiv_id": p.arxiv_id,
                                   "url": p.link, "abstract": p.abstract, "published": p.published,
                                   "citation_context": p.signals.get("citation_context", [])} for p in group]
            output.append(row)
    dump(output)


if __name__ == "__main__":
    main()
