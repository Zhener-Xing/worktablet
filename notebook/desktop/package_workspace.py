"""Inline the editor so desktop file exchange runs only in bundled code."""
from pathlib import Path
import re
import sys

root = Path(__file__).resolve().parents[1]
html = (root / 'index.html').read_text()
css = (root / 'assets/css/editor.css').read_text()
html = html.replace('<link rel="stylesheet" href="assets/css/editor.css">', '<style>' + css + '</style>')

def inline(match):
    code = (root / match.group(1)).read_text()
    assert '</script' not in code.lower()
    return '<script>\n' + code + '\n</script>'

html = re.sub(r'<script src="(assets/[^"]+.js)"></script>', inline, html)
Path(sys.argv[1]).write_text(html)

# Only the main window receives this script, in WKContentWorld "shelf".
# The shared DOM keeps document geometry in a single viewport for gestures.
import json
public = root.parent / 'daily/public'
markup = (public / 'index.html').read_text().split('<body>',1)[1].split('</body>',1)[0]
style = (public / 'styles.css').read_text().replace(':root', ':host')
style = re.sub(r'(?<![-\w])body\b', '.shell', style)
style += (root / 'desktop/Shelf.css').read_text()
fragment = '<style>'+style+'</style><div class="shell">'+markup+'</div>'
mount = """
const shelfHost = document.createElement('div');
shelfHost.id = 'shelf-host';
document.body.append(shelfHost);
window.shelfRoot = shelfHost.attachShadow({mode:'closed'});
window.shelfRoot.innerHTML = """ + json.dumps(fragment,ensure_ascii=False) + """;
document.body.classList.add('with-shelf');
"""
script = mount + (root / 'assets/js/file-graphic.js').read_text() + (public / 'reorder.js').read_text() + '\n' + (public / 'app.js').read_text()
Path(sys.argv[1]).with_name('shelf.js').write_text(script)
