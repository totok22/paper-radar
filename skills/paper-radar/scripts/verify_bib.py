from contextlib import closing
from pathlib import Path

from _workspace import context, dump, parser, rows
from local.bib_export import EXTENSIONS, export, verify
from local.fetch_pdf import resolve_target
from paper_radar.sources.citations import find_version, paper_entry
from paper_radar.state import atomic_write


def main():
    ap = parser("核验正式出版信息并导出参考文献")
    ap.add_argument("input", type=Path)
    ap.add_argument("--format", choices=["json", *EXTENSIONS], default="json")
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    cfg, store = context(args.config)
    output = []
    with closing(store):
        for row in rows(args.input):
            entry = paper_entry(row)
            p = resolve_target(cfg, entry)
            version = store.versions().get(p.arxiv_id) or find_version(cfg, entry)
            doi = (version or {}).get("doi") or p.doi
            record = {"title": p.title, "authors": p.authors, "published": p.published, "venue": p.venue,
                      "arxiv_id": p.arxiv_id, "doi": doi, "link": "https://doi.org/" + doi if doi else p.link}
            output.append(verify(record))
    if args.format == "json":
        if args.out:
            import json
            atomic_write(args.out, json.dumps(output, ensure_ascii=False, indent=2) + "\n")
        else:
            dump(output)
    elif args.out:
        atomic_write(args.out, export(output, args.format))
    else:
        print(export(output, args.format), end="")


if __name__ == "__main__":
    main()
