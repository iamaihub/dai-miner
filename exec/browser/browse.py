"""One browser action inside the image.

The model URL is this node's chat API, reached as dai-model (the host
loopback). This process does not read an outside provider key.
"""

import json
import os
import subprocess
import sys
from urllib.parse import urlparse


def hosts(task):
    found = []
    for token in task.split():
        if token.startswith('http://') or token.startswith('https://'):
            host = (urlparse(token).hostname or '').lower()
            if host:
                found.append((token, host))
    return found


def main():
    task = os.environ.get('DAI_TASK', '')
    allowed = {h.strip().lower() for h in os.environ.get('DAI_ALLOWED_ORIGINS', '').split(',') if h.strip()}
    pages = hosts(task)
    if not pages:
        print(json.dumps({'ok': False, 'error': 'origin required', 'done': True}))
        return 1
    for url, host in pages:
        if host not in allowed:
            print(json.dumps({'ok': False, 'error': 'origin not allowed', 'url': url, 'done': True}))
            return 1
    url = pages[0][0]
    profile = os.environ.get('DAI_PROFILE', '/tmp/chrome-empty')
    os.makedirs(profile, exist_ok=True)
    cmd = [
        'chromium',
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        f'--user-data-dir={profile}',
    ]
    if os.environ.get('DAI_HEADED') != '1':
        cmd.append('--headless=new')
    cmd += ['--dump-dom', url]
    # The model endpoint is present for browser-use. Chromium dump-dom does
    # not call it. No provider key is added to this environment.
    _model = os.environ.get('DAI_MODEL_URL', '')
    ran = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
    title = ''
    for line in (ran.stdout or '').splitlines():
        if '<title>' in line.lower():
            title = line.split('<title>', 1)[-1].split('</title>', 1)[0].strip()
            break
    print(json.dumps({
        'ok': ran.returncode == 0,
        'type': 'title',
        'url': url,
        'title': title,
        'done': True,
        'model': _model,
        'error': '' if ran.returncode == 0 else (ran.stderr or 'chromium failed')[:500],
    }))
    return 0 if ran.returncode == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
