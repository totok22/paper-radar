"""Optional launchd trigger for the console's existing scheduled run check."""
from requests import post

from .server import HOST, PORT


if __name__ == "__main__":
    response = post(f"http://{HOST}:{PORT}/api/schedule/tick", json={}, timeout=10)
    response.raise_for_status()
