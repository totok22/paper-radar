"""Initialize a clean Paper Radar workspace for a new user or fork."""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

from paper_radar.state import atomic_write, format_state, read_state

_APP_ROOT = Path(__file__).resolve().parents[1]
_DATA_REPO_GITIGNORE = ".env\n.cache/\n*.sqlite\n__pycache__/\n*.pyc\n"


def init_workspace(
    root: Path,
    *,
    force: bool = False,
    clean_reports: bool = False,
    local_only: bool = False,
    config_name: str = "config.yaml",
    with_workflow: bool = False,
    template_root: Path | None = None,
) -> dict:
    root = Path(root).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    tpl_root = Path(template_root).resolve() if template_root is not None else _APP_ROOT
    example_cfg = root / "config.example.yaml"
    if not example_cfg.is_file():
        example_cfg = tpl_root / "config.example.yaml"
    target_cfg = root / config_name
    if not example_cfg.is_file():
        raise FileNotFoundError(f"缺少模板文件：{example_cfg}")

    actions: list[str] = []
    if force or not target_cfg.exists():
        shutil.copyfile(example_cfg, target_cfg)
        actions.append(config_name)

    example_env = root / ".env.example"
    if not example_env.is_file():
        example_env = tpl_root / ".env.example"
    target_env = root / ".env"
    if example_env.is_file() and not target_env.exists():
        shutil.copyfile(example_env, target_env)
        actions.append(".env")

    if root != tpl_root:
        gitignore = root / ".gitignore"
        if not gitignore.exists():
            atomic_write(gitignore, _DATA_REPO_GITIGNORE)
            actions.append(".gitignore")

    if with_workflow:
        workflow_tpl = tpl_root / "deploy/daily.template.yml"
        workflow_dst = root / ".github/workflows/daily.yml"
        if workflow_tpl.is_file() and (force or not workflow_dst.exists()):
            workflow_dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(workflow_tpl, workflow_dst)
            actions.append(".github/workflows/daily.yml")

    data_dir = root / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    examples = tpl_root / "scripts/eval.example.json"
    initial_files = {
        "pushed.jsonl": "",
        "paper_deletions.json": "{}\n",
        "runs.jsonl": "",
        "feedback.jsonl": "",
        "versions.json": "{}\n",
        "zotero_manifest.json": json.dumps({"schema": 1, "records": [], "seeds": {}}, ensure_ascii=False) + "\n",
        "eval_set.json": examples.read_text(encoding="utf-8") if examples.is_file() else '{"cases": []}\n',
    }
    for name, content in initial_files.items():
        path = data_dir / name
        if force or not path.exists():
            atomic_write(path, content)
            actions.append(f"data/{name}")

    legacy_db = data_dir / "state.sqlite"
    if force and legacy_db.exists():
        legacy_db.unlink()
        actions.append("removed data/state.sqlite")

    if clean_reports:
        reports_dir = root / "reports"
        if reports_dir.is_dir():
            removed = 0
            for item in reports_dir.iterdir():
                if item.is_file() and item.suffix in {".md", ".html", ".json"}:
                    item.unlink()
                    removed += 1
            if removed:
                actions.append(f"cleaned {removed} reports")

    if local_only:
        settings_path = root / ".cache/console.json"
        settings = read_state(settings_path)
        settings["auto_pull"] = False
        atomic_write(settings_path, format_state(settings_path.name, settings))
        actions.append("auto_pull=false")

    return {"root": str(root), "actions": actions}


def main(argv=None):
    parser = argparse.ArgumentParser(description="初始化干净的 Paper Radar 工作区（适用于新用户或 Fork）")
    parser.add_argument("--force", action="store_true", help="覆盖现有 config.yaml 并清空 data/ 历史记录")
    parser.add_argument("--clean-reports", action="store_true", help="清理 reports/ 中的历史报告文件")
    parser.add_argument("--local-only", action="store_true", help="纯本地模式：关闭后台自动从 GitHub 拉取")
    parser.add_argument("--with-workflow", action="store_true", help="生成云端定时工作流 .github/workflows/daily.yml")
    parser.add_argument("--root", default=".", help="目标工作空间目录（默认当前目录）")
    args = parser.parse_args(argv)

    root = Path(args.root).expanduser().resolve()
    if not args.force and not args.local_only and not args.with_workflow and (root / "config.yaml").exists():
        print("检测到已有 config.yaml；如需重置为课题组默认配置并清空作者历史，请加 --force。", file=sys.stderr)
        print("示例：python -m paper_radar init --force --clean-reports [--local-only]", file=sys.stderr)
        raise SystemExit(1)

    result = init_workspace(
        root,
        force=args.force,
        clean_reports=args.clean_reports,
        local_only=args.local_only,
        with_workflow=args.with_workflow,
    )
    print("初始化完成：", ", ".join(result["actions"]) or "无需更改")
    if root != _APP_ROOT:
        print(f"运行 `python -m paper_radar -c {root / 'config.yaml'} ui` 打开控制台，并在「系统设置 → 密钥与通知」配置密钥。")
    else:
        print("运行 `python -m paper_radar ui` 打开控制台，在「方向与配置」填写研究主题。")
    if args.local_only:
        print("运行 `python -m paper_radar run --mode local --no-notify` 将结果写入本地收件箱。")
    else:
        print("可按需配置飞书和大模型密钥。")


if __name__ == "__main__":
    main()
