"""Keep the console launcher alive while its serving process restarts."""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from paper_radar.util import no_window_kwargs

from .autostart import setup_windowless_logging

HANDOFF = "PAPER_RADAR_CONSOLE_HANDOFF"
KEEP_PORT = "PAPER_RADAR_CONSOLE_KEEP_PORT"


def _terminate(signum, _frame):
    raise SystemExit(128 + signum)


def launch(config_path, port, *, verbose=False):
    windowless = sys.stdout is None or sys.stderr is None
    setup_windowless_logging(config_path)
    handoff = os.environ.pop(HANDOFF, None)
    if handoff:
        from .server import serve

        restart = serve(config_path, port, restartable=True, exact_port=os.environ.pop(KEEP_PORT, "") == "1")
        if restart:
            Path(handoff).write_text(json.dumps(restart), encoding="utf-8")
        return 0

    command = [sys.executable, "-m", "paper_radar"]
    if verbose:
        command.append("--verbose")
    # Keep the launcher PID for the terminal or login service. Only a completed
    # restart handoff starts another worker, so crashes do not create a loop.
    previous_handler = signal.signal(signal.SIGTERM, _terminate)
    popen_kwargs = no_window_kwargs() if windowless else {}
    repo_root = Path(__file__).resolve().parents[1]
    try:
        with TemporaryDirectory(prefix="paper-radar-console-") as temp:
            path = Path(temp) / "restart.json"
            env = {**os.environ, HANDOFF: str(path)}
            while True:
                args = [*command, "-c", str(config_path), "ui"]
                if port is not None:
                    args += ["--port", str(port)]
                with subprocess.Popen(args, cwd=str(repo_root), env=env, **popen_kwargs) as worker:
                    try:
                        status = worker.wait()
                    except KeyboardInterrupt:
                        # The serving process receives Ctrl+C from the same terminal.
                        return worker.wait()
                    except SystemExit:
                        worker.terminate()
                        raise
                if status or not path.is_file():
                    return status
                restart = json.loads(path.read_text(encoding="utf-8"))
                path.unlink()
                config_path, port = restart["config_path"], restart["port"]
                env[KEEP_PORT] = "1"
    finally:
        signal.signal(signal.SIGTERM, previous_handler)
