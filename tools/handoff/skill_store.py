"""Atomic local skill snapshots shared by the Mac relay and SITL."""
import json
import os
from pathlib import Path
import tempfile

PATH = Path(os.getenv("F450_SKILLS_PATH", Path.home() / "Library/Application Support/F450/skills.json"))


def checked(payload):
    items = payload.get("skills") if isinstance(payload, dict) else None
    if not isinstance(items, list) or len(items) > 32:
        raise ValueError("Invalid skills")
    for entry in items:
        if not isinstance(entry, dict):
            raise ValueError("Invalid skill")
        trigger, summary, steps = (entry.get(key) for key in ("trigger", "reasoning", "steps"))
        if not isinstance(trigger, str) or not 1 <= len(trigger.strip()) <= 160:
            raise ValueError("Invalid trigger")
        if not isinstance(summary, str) or len(summary) > 240:
            raise ValueError("Invalid summary")
        if not isinstance(steps, list) or not 1 <= len(steps) <= 12:
            raise ValueError("Invalid steps")
    return items


def read():
    try:
        return checked({"skills": json.loads(PATH.read_text())})
    except FileNotFoundError:
        return []


def save(items):
    content = json.dumps(checked({"skills": items}), allow_nan=False)
    PATH.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=PATH.parent, mode="w", delete=False) as temp:
        temp.write(content)
    os.replace(temp.name, PATH)
