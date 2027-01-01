"""Add CAPPORT to the existing HTTPS virtual host, retaining account protection."""
from pathlib import Path
import json
import re

def configure(conf, dns):
    match = re.search(r'(?m)^\s*server_name\s+([a-z0-9-]{1,63}\.duckdns\.org);', conf)
    if not match or 'listen 10.42.0.1:443 ssl;' not in conf[:match.start()]:
        raise ValueError("Unexpected FarmDrone TLS server")
    host = match[1]
    url = 'https://' + host
    body = json.dumps({'captive': True, 'user-portal-url': url+'/farm-welcome'})
    block = """
    # FarmDrone CAPPORT
    location = /farm-capport {
      default_type application/captive+json;
      add_header Cache-Control "private, no-store" always;
      return 200 '%s';
    }
    location = /farm-welcome {
      default_type text/html;
      add_header Cache-Control "no-store" always;
      add_header X-Frame-Options DENY always;
      alias /etc/farmdrone/iphone.html;
    }
    # End FarmDrone CAPPORT""" % body
    if block not in conf:
        if '/farm-capport' in conf or '/farm-welcome' in conf:
            raise ValueError("Conflicting portal location")
        conf = conf[:match.end()] + block + conf[match.end():]
    option = 'dhcp-option-force=114,'+url+'/farm-capport'
    for line in dns.splitlines():
        if re.match(r'^\s*dhcp-option(?:-force)?=(?:[^,]+,)*(114|option:captive-portal),',line) and line != option:
            raise ValueError("Conflicting DHCP option")
    for entry in (f'address=/{host}/10.42.0.1','address=/captive.apple.com/10.42.0.1',option):
        if entry not in dns.splitlines():
            dns = dns.rstrip()+'\n'+entry+'\n'
    return conf, dns, host

if __name__ == '__main__':
    conf,dns,host = configure(Path('old.conf').read_text(),Path('old.dns').read_text())
    Path('new.conf').write_text(conf)
    Path('new.dns').write_text(dns)
    Path('iphone.html').write_text(Path('welcome.in').read_text().replace('HOSTNAME',host))
    print(host)
