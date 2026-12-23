"""Render a single validated hostname into the existing staged release."""
from pathlib import Path
import re
import sys

DUCKDNS_PATTERN = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.duckdns\.org")

WELCOME_CERT_SCRIPT = """<script>
fetch('/certificate',{cache:'no-store'}).then(r=>r.ok?r.text():Promise.reject()).then(text=>{
 const ready=text.startsWith('Ready · ') && Date.parse(text.slice(8).trim())>Date.now();
 for(const id of ['secure','secondary']) document.getElementById(id).hidden=!ready;
 document.getElementById('certificate').textContent=ready?'Secure login available · '+text.slice(8).trim():text.startsWith('Ready')?'Certificate expired. Connect the Pi to home Wi-Fi.':text;
}).catch(()=>document.getElementById('certificate').textContent='Secure login unavailable.');
"""


def update(name, pairs):
    """Apply required literal string replacements to a release file or exit on mismatch."""
    path = Path(name)
    data = path.read_text()
    for old, new in pairs:
        if old not in data:
            sys.exit("Unexpected release file " + name)
        data = data.replace(old, new)
    path.write_text(data)


def configure(host):
    """Rewrite staged cockpit, nginx, dnsmasq, and welcome files for a validated DuckDNS host."""
    if not DUCKDNS_PATTERN.fullmatch(host):
        sys.exit("Invalid DuckDNS hostname")

    origin = ("https://10.42.0.1", "https://" + host)
    update("payload/app.py", [origin, ('request.host == "10.42.0.1"', f'request.host == "{host}"')])
    update("payload/wireless.py", [origin])
    update(
        "nginx.conf",
        [
            ("server_name 10.42.0.1;", f"server_name {host};"),
            ("$host != 10.42.0.1", "$host != " + host),
            (
                "location = /welcome",
                "location = /certificate { alias /etc/farmdrone/tls-status; default_type text/plain; }\n"
                "    location = /welcome",
            ),
        ],
    )
    with open("probes.conf", "a") as probes:
        probes.write(f"\naddress=/{host}/10.42.0.1\n")

    secure_links = (
        f'<a id="secure" href="https://{host}/#flight" hidden>Connect to F450 &nbsp; →</a>\n'
        '<p id="certificate">Checking secure login…</p>\n'
        '<a class="secondary" href="#connected">Flight monitor &amp; simulator</a>'
    )
    update(
        "welcome.html",
        [
            origin,
            ('<a href="#connected">Connect to F450 &nbsp; →</a>', secure_links),
            ('<a class="secondary" href="https://', '<a id="secondary" hidden class="secondary" href="https://'),
            ("<script>", WELCOME_CERT_SCRIPT),
            ("<style>", "<style>[hidden]{display:none!important}"),
        ],
    )


if __name__ == "__main__":
    configure(sys.argv[1])
