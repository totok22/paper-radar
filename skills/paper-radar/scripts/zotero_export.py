from contextlib import closing
from pathlib import Path

from _workspace import context, dump, parser
from local.zotero_sync import make_manifest, read_library
from paper_radar.state import atomic_write, format_state, read_state


def main():
    ap = parser("导出本地 Zotero 脱敏条目")
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    cfg, store = context(args.config)
    with closing(store):
        opts = read_state(store.cache_dir / "console.json").get("zotero") or {}
        manifest = make_manifest(*read_library(cfg.get("zotero") or {}), opts)
    if args.out:
        atomic_write(args.out, format_state(args.out.name, manifest))
        dump({"path": str(args.out), "records": len(manifest["records"])})
    else:
        dump(manifest)


if __name__ == "__main__":
    main()
