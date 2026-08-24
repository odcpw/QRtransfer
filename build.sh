#!/usr/bin/env bash
# Assemble the single-file sender page: replaces <!--@inline path--> markers
# in src/send.template.html with inline <script> blocks. Output: send.html
set -euo pipefail
cd "$(dirname "$0")"

python3 - <<'EOF'
import re, pathlib

root = pathlib.Path('.')
template = (root / 'src' / 'send.template.html').read_text()

def inline(match):
    path = match.group(1).strip()
    body = (root / path).read_text()
    return f'<script>\n/* --- inlined from {path} --- */\n{body}\n</script>'

out = re.sub(r'<!--@inline\s+(.+?)-->', inline, template)
(root / 'send.html').write_text(out)
size = len(out.encode())
print(f'send.html written: {size/1024:.0f} KB')
EOF

node test/codec.test.mjs > /dev/null && echo "codec tests: PASS"
