"""Install Paper Radar as a macOS login agent using the current Python environment."""
from __future__ import annotations

import argparse
import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uninstall", action="store_true")
    parser.add_argument("--prepare", type=Path, help="写入指定目录以检查 plist，不启动服务")
    parser.add_argument("--system-timer", action="store_true", help="额外使用 launchd 唤醒备选运行检查")
    args = parser.parse_args()
    if sys.platform != "darwin" and args.prepare is None:
        parser.error("launchd 安装仅支持 macOS")
    here = Path(__file__).resolve().parent
    root = here.parents[1]
    home = args.prepare or Path.home() / "Library/LaunchAgents"
    logs = root / ".cache/launchd"
    home.mkdir(parents=True, exist_ok=True)
    logs.mkdir(parents=True, exist_ok=True)
    domain = f"gui/{os.getuid()}"
    names = ["com.paper-radar.console"]
    if args.system_timer or args.uninstall:
        names.append("com.paper-radar.local-run")
    for label in names:
        destination = home / f"{label}.plist"
        exists = args.prepare is None and subprocess.run(
            ["launchctl", "print", f"{domain}/{label}"], capture_output=True,
        ).returncode == 0
        if exists:
            subprocess.run(["launchctl", "bootout", f"{domain}/{label}"], check=True)
        if args.uninstall:
            destination.unlink(missing_ok=True)
            continue
        plist = plistlib.loads((here / destination.name).read_bytes())
        plist["WorkingDirectory"] = str(root)
        plist["ProgramArguments"][0] = sys.executable
        plist["StandardOutPath"] = str(logs / f"{label}.stdout.log")
        plist["StandardErrorPath"] = str(logs / f"{label}.stderr.log")
        # Finder-launched daemons do not start an interactive shell or load fnm.
        node = shutil.which("node")
        path = os.pathsep.join(filter(None, [str(Path(node).resolve().parent) if node else None,
                                            "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]))
        plist["EnvironmentVariables"] = {"PATH": path}
        temporary = destination.with_suffix(".tmp")
        temporary.write_bytes(plistlib.dumps(plist))
        os.replace(temporary, destination)
        if args.prepare is None:
            subprocess.run(["launchctl", "bootstrap", domain, str(destination)], check=True)
        print(destination)


if __name__ == "__main__":
    main()
