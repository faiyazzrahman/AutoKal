"""AutoKal Native Windows Desktop Application (pywebview + embedded FastAPI server)."""
from __future__ import annotations

import argparse
import socket
import sys
import threading
import time
import webbrowser
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import uvicorn
from backend.config import settings
from backend.main import app


def _find_available_port(host: str, preferred_port: int) -> int:
    for port in range(preferred_port, preferred_port + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((host, port))
                return port
            except OSError:
                continue
    return preferred_port


def _wait_for_server(host: str, port: int, timeout: float = 10.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex((host, port)) == 0:
                return True
        time.sleep(0.1)
    return False


def main() -> None:
    parser = argparse.ArgumentParser(description="AutoKal Windows Desktop App")
    parser.add_argument("--browser", action="store_true", help="Open in default web browser instead of pywebview")
    parser.add_argument("--host", default=settings.HOST, help="Bind host (default 127.0.0.1)")
    parser.add_argument("--port", type=int, default=settings.PORT, help="Bind port (default 8765)")
    args = parser.parse_args()

    port = _find_available_port(args.host, args.port)
    url = f"http://{args.host}:{port}"

    config = uvicorn.Config(app, host=args.host, port=port, log_level="warning")
    server = uvicorn.Server(config)
    server_thread = threading.Thread(target=server.run, daemon=True)
    server_thread.start()

    if not _wait_for_server(args.host, port):
        print("Error: AutoKal backend server failed to start.", file=sys.stderr)
        sys.exit(1)

    if args.browser:
        print(f"AutoKal running at {url} — press Ctrl+C to stop.")
        webbrowser.open(url)
        try:
            while server_thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            server.should_exit = True
        return

    try:
        import webview

        webview.create_window(
            title="AutoKal — Live Outbound Caller",
            url=url,
            width=1440,
            height=900,
            min_size=(1120, 700),
            text_select=True,
        )
        webview.start(debug=False)
    except Exception as exc:
        print(f"pywebview unavailable ({exc}); falling back to browser at {url}")
        webbrowser.open(url)
        try:
            while server_thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
    finally:
        server.should_exit = True


if __name__ == "__main__":
    main()
