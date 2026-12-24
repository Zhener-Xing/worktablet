#!/bin/bash
# Build a separate test application with an in-memory database and isolated preferences.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
testdir=$(mktemp -d "$PWD/build/drag.XXXXXX")
mkdir -p "$testdir/notebook" "$testdir/daily"
cp -R notebook/index.html notebook/assets notebook/desktop "$testdir/notebook/"
cp -R daily/public daily/tools daily/package.json "$testdir/daily/"
cp -R agent "$testdir/"
python3 - "$testdir" <<'PY'
from pathlib import Path
import sys
root=Path(sys.argv[1])
p=root/'notebook/desktop/main.swift'
s=p.read_text().replace('        buildMenu()', '''        UserDefaults.standard.set(true,forKey:"hideDesktopPet")
        Task { await self.testPages() }
        buildMenu()''')
p.write_text(s.replace("config.websiteDataStore = .default()", "config.websiteDataStore = WKWebsiteDataStore(forIdentifier: UUID())")+Path("tests/library_drag.swift").read_text())
p=root/'daily/public/app.js'
s=p.read_text()
assert s.rstrip().endswith('window.refreshLibrary();')
p.write_text(s.rstrip().removesuffix('window.refreshLibrary();')+Path("tests/fixtures/library_drag.js").read_text())
PY
app="$testdir/DragQA.app"
ZHIXU_WORKSPACE_URL=http://127.0.0.1:23891/ ZHIXU_BUNDLE_ID=local.zhixu.drag.qa bash "$testdir/notebook/desktop/build.sh" "$app"
ZHIXU_QA_INBOX="$testdir/inbox" "$app/Contents/MacOS/worktablet"
