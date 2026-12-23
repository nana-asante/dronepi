"""Resumable USGS NAIP statewide imagery download. Never reads aircraft data."""
from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
from pathlib import Path
import shutil
import subprocess
import time
from urllib.parse import urlencode

BASE = Path(__file__).resolve().parents[1] / "static/fpv"
ROOT = BASE / "tennessee-aerial"
SERVICE = "https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage"

MIN_FREE_BYTES = 20 * 1024 ** 3
LARGE_STEP_DEGREES_E3 = 50
LARGE_TILE_SIZE = "3240,4000"
SMALL_TILE_SIZE = "1296,1600"
JPEG_COMPRESSION_QUALITY = 80
MIN_VALID_TILE_BYTES = 1024
JPEG_TRAILER_WINDOW_BYTES = 65536
JPEG_SOI_MARKER = b"\xff\xd8"
JPEG_EOI_MARKER = b"\xff\xd9"
CENTER_LON_E3 = -86000
CENTER_LAT_E3 = 35750
MAX_WORKERS = 3
MAX_ATTEMPTS = 4
BATCH_SIZE = 6
MAX_CONSECUTIVE_EMPTY_BATCHES = 2
RETRY_SLEEP_SECONDS = 10


def _is_valid_jpeg_file(path):
    """Verify non-trivial size, JPEG header, and EOI marker within the tail window."""
    size = path.stat().st_size
    if size <= MIN_VALID_TILE_BYTES:
        return False

    with path.open("rb") as stream:
        header = stream.read(2)
        stream.seek(max(0, size - JPEG_TRAILER_WINDOW_BYTES))
        return header == JPEG_SOI_MARKER and JPEG_EOI_MARKER in stream.read()


def download(job):
    """Download one USGS NAIP JPEG tile atomically via a .part file if not already cached."""
    step, east_e3, north_e3 = job
    target = ROOT / f"{step}_{east_e3}_{north_e3}.jpg"
    if target.is_file():
        return True

    if shutil.disk_usage(ROOT).free < MIN_FREE_BYTES:
        raise RuntimeError("Less than 20 GiB free. Download paused.")

    tmp = target.with_suffix(".part")
    bounds = ",".join(str(val / 1000) for val in (east_e3, north_e3, east_e3 + step, north_e3 + step))
    params = {
        "bbox": bounds,
        "bboxSR": 4326,
        "imageSR": 3857,
        "size": LARGE_TILE_SIZE if step == LARGE_STEP_DEGREES_E3 else SMALL_TILE_SIZE,
        "adjustAspectRatio": "false",
        "format": "jpg",
        "compressionQuality": JPEG_COMPRESSION_QUALITY,
        "f": "image",
    }
    url = f"{SERVICE}?{urlencode(params, safe=',')}"
    curl_cmd = [
        "curl", "--retry", "1", "--retry-delay", "3", "--fail", "--silent",
        "--show-error", "--max-time", "100", "--connect-timeout", "12",
        "-o", str(tmp), url,
    ]
    result = subprocess.run(curl_cmd)
    if result.returncode == 0 and _is_valid_jpeg_file(tmp):
        tmp.replace(target)
        return True

    tmp.unlink(missing_ok=True)
    return False


def _write_progress(status, total):
    """Atomically write download status JSON for UI progress displays."""
    files = [path.stem for path in ROOT.glob("*.jpg")]
    tmp = ROOT / "progress.tmp"
    tmp.write_text(json.dumps({"status": status, "total": total, "files": files}))
    tmp.replace(ROOT / "progress.json")
    return len(files)


def _load_pending_jobs():
    """Load the indexed Tennessee tiles ordered outward from central Tennessee."""
    index = json.loads((BASE / "tn-aerial.json").read_text())
    jobs = [
        (int(step), east_e3, north_e3)
        for step, points in index.items()
        for east_e3, north_e3 in sorted(points, key=lambda q: abs(q[0] - CENTER_LON_E3) + abs(q[1] - CENTER_LAT_E3))
    ]
    pending = [job for job in jobs if not (ROOT / ("%s_%s_%s.jpg" % job)).exists()]
    return len(jobs), pending


def main():
    """Acquire an exclusive lock and resume downloading missing Tennessee NAIP imagery tiles."""
    ROOT.mkdir(exist_ok=True)
    lock = (ROOT / "download.lock").open("w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("Tennessee download already running.")
        return

    total, jobs = _load_pending_jobs()
    _write_progress("downloading", total)
    failures = 0

    try:
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
            for _attempt in range(MAX_ATTEMPTS):
                missing = []
                for offset in range(0, len(jobs), BATCH_SIZE):
                    chunk = jobs[offset:offset + BATCH_SIZE]
                    results = list(pool.map(download, chunk))
                    missing.extend(job for job, ok in zip(chunk, results) if not ok)
                    failures = failures + 1 if not any(results) else 0
                    print(_write_progress("downloading", total), "/", total, flush=True)
                    if failures >= MAX_CONSECUTIVE_EMPTY_BATCHES:
                        return
                if not missing:
                    break
                jobs = missing
                time.sleep(RETRY_SLEEP_SECONDS)
    finally:
        if _write_progress("paused", total) == total:
            _write_progress("complete", total)


if __name__ == "__main__":
    main()
