"""Inject the desktop browser handoff script into the Pi captive-portal welcome page."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

HANDOFF_MARKER = "// F450 desktop browser handoff"
WELCOME_PATH = Path("/etc/farmdrone/welcome.html")
NGINX_CONF_PATH = Path("/etc/farmdrone/nginx.conf")
DUCKDNS_PATTERN = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.duckdns\.org")


def _resolve_host():
    """Resolve the Pi's DuckDNS hostname from argv, F450_HOST, or /etc/farmdrone/nginx.conf."""
    candidate = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("F450_HOST", "").strip()
    if not candidate and NGINX_CONF_PATH.is_file():
        match = re.search(r"^\s*server_name\s+([^;\s]+)\s*;", NGINX_CONF_PATH.read_text(), re.MULTILINE)
        if match:
            candidate = match.group(1)

    if not DUCKDNS_PATTERN.fullmatch(candidate):
        sys.exit("Set F450_HOST to a valid *.duckdns.org hostname or configure nginx server_name first.")

    return candidate


def _inject_button_script(page, script_source):
    """Replace an existing handoff script block or insert one before closing </html>."""
    if HANDOFF_MARKER in page:
        start = page.index(HANDOFF_MARKER)
        end = page.index("</script>", start)
        return f"{page[:start]}{script_source}\n{page[end:]}"

    assert page.count("</html>") == 1
    return page.replace("</html>", f"<script>\n{script_source}\n</script></html>")


def main():
    """Validate welcome.html markers, update the embedded handoff script, and install atomically."""
    expected_url = f"https://{_resolve_host()}/#flight"
    page = WELCOME_PATH.read_text()
    if 'id="secure"' not in page or expected_url not in page or page.count("</body>") > 1:
        sys.exit("Unexpected hotspot page. Stopped.")

    updated_page = _inject_button_script(page, Path("button.js").read_text())
    shutil.copyfile(WELCOME_PATH, "welcome.before.html")
    Path("welcome.new.html").write_text(updated_page)
    subprocess.run(["sudo", "-S", "-p", "", "install", "-m644", "welcome.new.html", str(WELCOME_PATH)], check=True)
    assert updated_page == WELCOME_PATH.read_text()
    print("Button installed", flush=True)


if __name__ == "__main__":
    main()
