"""Reuse only verified static assets from unfinished F450 installations."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys

HASH_CHUNK_BYTES = 1024 * 1024
MIB = 1024 ** 2
RESERVE_BYTES = 512 * MIB
STAGING_HEADROOM_BYTES = 8 * MIB
FILE_BLOCK_OVERHEAD_BYTES = 4096
STALE_DIR_PATTERN = re.compile(r"portal\.[A-Za-z0-9]{8}")


def digest(path):
    """Compute the SHA-256 hex digest of a file using fixed 1 MiB reads."""
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(HASH_CHUNK_BYTES), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def _matches_manifest(candidate_dir, files):
    """Verify every expected static asset inside candidate_dir matches exact size and SHA-256."""
    for name, size, expected_sha in files:
        src = candidate_dir / name
        if (src.resolve() != src or not src.is_file()
                or src.stat().st_size != size or digest(src) != expected_sha):
            return False
    return True


def _link_cached_assets(candidate_dir, stage, files):
    """Hard-link verified assets from a previous unfinished staging directory."""
    for name, _, _ in files:
        dst = stage / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        os.link(candidate_dir / name, dst)


def prepare(stage, files, free):
    """Reuse verified static assets when available or verify sufficient disk space for transfer."""
    if free < RESERVE_BYTES + STAGING_HEADROOM_BYTES:
        sys.exit("Not enough working space. Keep at least 520 MiB free.")

    for old in stage.parent.glob("portal.????????"):
        eligible = (
            STALE_DIR_PATTERN.fullmatch(old.name)
            and old != stage
            and not old.is_symlink()
            and not (old / "backup").exists()
            and (old / "install").is_file()
        )
        if eligible and _matches_manifest(old, files):
            _link_cached_assets(old, stage, files)
            return "cached"

    needed = RESERVE_BYTES + STAGING_HEADROOM_BYTES + sum(size + FILE_BLOCK_OVERHEAD_BYTES for _, size, _ in files)
    if free < needed:
        shortfall_mib = (needed - free) // MIB + 1
        sys.exit(f"No compatible cache. Free {shortfall_mib} more MiB to install.")

    return "transfer"


if __name__ == "__main__":
    stage_dir = Path.cwd()
    print(prepare(stage_dir, json.load(sys.stdin), shutil.disk_usage(stage_dir).free))
