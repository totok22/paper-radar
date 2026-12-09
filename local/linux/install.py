"""Install or remove the systemd --user service for Ubuntu / Linux."""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

SERVICE_NAME = "paper-radar-console.service"
TEMPLATE = Path(__file__).resolve().parent / SERVICE_NAME


def render(root: Path, python: Path, logs: Path) -> str:
    text = TEMPLATE.read_text(encoding="utf-8")
    for token, value in (
        ("REPOSITORY", str(root)),
        ("PYTHON", str(python)),
        ("OUTPUT_LOG", str(logs / "console.out.log")),
        ("ERROR_LOG", str(logs / "console.err.log")),
    ):
        text = text.replace(token, value)
    return text


def main(argv=None):
    parser = argparse.ArgumentParser(description="安装或卸载 Ubuntu/Linux systemd 用户级自启服务")
    parser.add_argument("--uninstall", action="store_true", help="停止并卸载用户级服务")
    parser.add_argument("--prepare", type=Path, help="仅渲染 unit 文件到指定目录（用于校验）")
    args = parser.parse_args(argv)

    if not sys.platform.startswith("linux") and args.prepare is None:
        parser.error("systemd 服务安装仅支持 Linux / Ubuntu")

    root = Path(__file__).resolve().parents[2]
    logs = root / ".cache/systemd"
    logs.mkdir(parents=True, exist_ok=True)
    target_dir = args.prepare or (Path.home() / ".config/systemd/user")
    target_dir.mkdir(parents=True, exist_ok=True)
    unit_path = target_dir / SERVICE_NAME

    if args.uninstall:
        if args.prepare is None:
            subprocess.run(["systemctl", "--user", "disable", "--now", SERVICE_NAME], check=False)
        unit_path.unlink(missing_ok=True)
        if args.prepare is None:
            subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
        print(f"已卸载 {unit_path}")
        return

    unit_path.write_text(render(root, Path(sys.executable), logs), encoding="utf-8")
    if args.prepare is not None:
        print(f"已生成 {unit_path}")
        return

    subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "--user", "enable", "--now", SERVICE_NAME], check=True)
    print(f"已安装并启动 {SERVICE_NAME}（控制台地址：http://127.0.0.1:8765）")


if __name__ == "__main__":
    main()
