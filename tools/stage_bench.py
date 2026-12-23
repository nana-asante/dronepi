"""Prepare a bench update in a private staging directory beside the Pi site."""
from pathlib import Path
import shutil
import sys

BENCH_MARKER = "def bench_key():"
STATUS_ROUTE_ANCHOR = '@app.route("/api/status")'
STATUS_SNAPSHOT_MARKER = '"camera_issue": camera_issue, **monitor.snapshot()'
CHECKED_MODULES = ("app.py", "telemetry.py", "controller_params.py")
BACKUP_FILES = ("app.py", "telemetry.py", "controller_params.py", "data/bench.key")


def _merge_bench_routes(source_app, current_app):
    """Splice updated bench endpoints and bench_ready status flag into the deployed Pi app.py."""
    if BENCH_MARKER in current_app:
        current_app = (
            current_app[:current_app.index(BENCH_MARKER)]
            + current_app[current_app.index(STATUS_ROUTE_ANCHOR):]
        )

    if current_app.count(STATUS_ROUTE_ANCHOR) != 1 or "monitor = Telemetry(" not in current_app:
        raise SystemExit("Unknown Pi dashboard. No update installed.")

    routes = source_app[source_app.index(BENCH_MARKER):source_app.index(STATUS_ROUTE_ANCHOR)]
    updated = current_app.replace(STATUS_ROUTE_ANCHOR, routes + STATUS_ROUTE_ANCHOR)

    if '"bench_ready":' not in updated:
        if STATUS_SNAPSHOT_MARKER not in updated:
            raise SystemExit("Unknown status format. No update installed.")
        updated = updated.replace(STATUS_SNAPSHOT_MARKER, '"bench_ready": bool(bench_key()), ' + STATUS_SNAPSHOT_MARKER)

    return updated


def main(stage_dir):
    """Stage merged backend code, compile-check Python files, and back up live files."""
    stage = Path(stage_dir).resolve()
    site = stage.parent / "site"
    merged_app = _merge_bench_routes((stage / "app.py").read_text(), (site / "app.py").read_text())
    (stage / "app.py").write_text(merged_app)

    for name in CHECKED_MODULES:
        compile((stage / name).read_text(), name, "exec")

    backup = stage / "backup"
    backup.mkdir()
    for relative_path in BACKUP_FILES:
        src = site / relative_path
        if src.exists():
            shutil.copy2(src, backup / Path(relative_path).name)


if __name__ == "__main__":
    main(sys.argv[1])
