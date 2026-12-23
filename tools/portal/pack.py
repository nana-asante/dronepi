"""Produce portable archives without host metadata or future timestamps."""
import io
import json
from pathlib import Path
import sys
import tarfile

from reuse import digest

ALLOWED_ROOTS = ("payload", "tls", "install", "welcome.html", "probes.conf", "nginx.conf")
EXCLUDED_SUBDIRS = [("payload", "captures"), ("payload", "data")]


def _should_package(path):
    """Filter bundle files to deployable cockpit code, config, and static assets."""
    if "__pycache__" in path.parts or path.name.startswith("."):
        return False

    if path.parts[0] not in ALLOWED_ROOTS:
        return False

    return path.parts[:2] not in EXCLUDED_SUBDIRS


def _build_welcome_bytes(path):
    """Inject the Mac handoff button script into welcome.html before packaging."""
    button = Path(__file__).resolve().parents[1] / "handoff/button.js"
    page = path.read_text().replace("</script>", "\n" + button.read_text() + "\n</script>")
    return page.encode()


def pack(src, out):
    """Write reproducible GNU tarballs (`core.tar.gz`, `assets.tar.gz`) and asset manifest."""
    asset_manifest = []
    with (
        tarfile.open(out / "core.tar.gz", "w:gz", format=tarfile.GNU_FORMAT) as core,
        tarfile.open(out / "assets.tar.gz", "w:gz", format=tarfile.GNU_FORMAT) as assets,
    ):
        for file_path in sorted(src.rglob("*")):
            rel_path = file_path.relative_to(src)
            if not file_path.is_file() or file_path.is_symlink() or not _should_package(rel_path):
                continue

            is_static = rel_path.parts[:3] == ("payload", "static", "fpv")
            if is_static:
                asset_manifest.append((str(rel_path), file_path.stat().st_size, digest(file_path)))

            info = tarfile.TarInfo(str(rel_path))
            info.size = file_path.stat().st_size
            info.mtime = 0

            if rel_path == Path("welcome.html"):
                content = _build_welcome_bytes(file_path)
                info.size = len(content)
                core.addfile(info, io.BytesIO(content))
            else:
                with file_path.open("rb") as data:
                    (assets if is_static else core).addfile(info, data)

    (out / "assets.json").write_text(json.dumps(asset_manifest))


if __name__ == "__main__":
    source_dir, output_dir = map(Path, sys.argv[1:])
    pack(source_dir, output_dir)
