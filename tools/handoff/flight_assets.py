"""Serve only packaged dashboard resources. All live and account requests stay on the Pi."""
from pathlib import Path
import re
import shutil

ROOT = Path(__file__).resolve().parent / "fpv"
if not ROOT.is_dir():
    ROOT = ROOT.parent.parent.parent / "static" / "fpv"

TYPES = {
    ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
    ".wasm": "application/wasm", ".onnx": "application/octet-stream",
    ".json": "application/json", ".jpg": "image/jpeg", ".gz": "application/gzip",
}
ALLOWED = re.compile(
    r"(?:[a-zA-Z0-9_][-a-zA-Z0-9_.]*\.(?:js|mjs|css)|depth\.onnx|"
    r"ort-wasm-simd-threaded\.wasm|tn-aerial\.json|tn/(?:major|-?\d+_-?\d+)\.gz|"
    r"tennessee-aerial/(?:progress\.json|\d+_-?\d+_-?\d+\.jpg))"
)


def serve(handler, route):
    name = route[len("/static/fpv/"):]
    if not ALLOWED.fullmatch(name):
        return False
    path = ROOT / name
    if not path.is_file() or path.resolve() != path:
        return False
    stat = path.stat()
    tag = f'"{stat.st_mtime_ns:x}-{stat.st_size:x}"'
    cached = handler.headers.get("If-None-Match") == tag
    handler.send_response(304 if cached else 200)
    handler.send_header("ETag", tag)
    cache = "max-age=3600" if path.suffix in (".jpg", ".gz", ".onnx") else "no-cache"
    handler.send_header("Cache-Control", "private, " + cache)
    handler.send_header("X-Content-Type-Options", "nosniff")
    if not cached:
        handler.send_header("Content-Length", str(stat.st_size))
        handler.send_header("Content-Type", TYPES[path.suffix])
    handler.end_headers()
    if not cached and handler.command == "GET":
        with path.open("rb") as source:
            shutil.copyfileobj(source, handler.wfile, 256 * 1024)
    return True
