"""Windowless entrypoint for Windows HKCU Run autostart (independent of cwd)."""
from __future__ import annotations

import os
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def _find_config_arg(args: list[str]) -> str | None:
    for idx, tok in enumerate(args):
        if tok in {"-c", "--config"} and idx + 1 < len(args):
            return args[idx + 1]
        if tok.startswith("--config="):
            return tok.split("=", 1)[1]
    return None


def main(argv: list[str] | None = None) -> int:
    os.chdir(REPO_ROOT)
    root_str = str(REPO_ROOT)
    if root_str not in sys.path:
        sys.path.insert(0, root_str)

    from local.autostart import setup_windowless_logging
    from paper_radar.cli import main as cli_main

    args = list(sys.argv[1:] if argv is None else argv)
    setup_windowless_logging(_find_config_arg(args), REPO_ROOT)
    if not args or args[-1] != "ui":
        args.append("ui")
    return int(cli_main(args) or 0)


if __name__ == "__main__":
    raise SystemExit(main())
