#!/bin/bash
set -eu
TASK_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$TASK_DIR/../.." && pwd)"
TASK_APP="${1:-$PROJECT_DIR/worktablet.app}"
mkdir -p "$TASK_APP/Contents/MacOS" "$TASK_APP/Contents/Resources"
bash "$TASK_DIR/icon/build.sh" "$TASK_APP/Contents/Resources/worktablet.icns"
python3 "$TASK_DIR/package_workspace.py" "$TASK_APP/Contents/Resources/workspace.html"
TASK_FLAGS=(-O)
if [[ "${ZHIXU_BUNDLE_ID:-}" == *.qa ]]; then TASK_FLAGS=(-Onone -D ZHIXU_QA); fi
xcrun swiftc "${TASK_FLAGS[@]}" -swift-version 5 -target "$(uname -m)-apple-macos14.0" -module-cache-path /tmp/zhixu-swift-module-cache -framework AppKit -framework WebKit -framework UniformTypeIdentifiers -framework AVFoundation "$TASK_DIR/main.swift" "$TASK_DIR/DailyBridge.swift" "$TASK_DIR/DesktopSticky.swift" "$TASK_DIR/PageNavigation.swift" "$TASK_DIR/QuestionSession.swift" "$TASK_DIR/PetBubble.swift" "$TASK_DIR/AgentChat.swift" "$TASK_DIR/AgentRunner.swift" "$TASK_DIR/SelectionCrop.swift" "$TASK_DIR/CloudSession.swift" "$TASK_DIR/DoubaoSelection.swift" "$TASK_DIR/ScreenInk.swift" "$TASK_DIR/BoxSelection.swift" "$TASK_DIR/NoteDrop.swift" "$TASK_DIR/DesktopPet.swift" "$TASK_DIR/PhotoShelf.swift" "$TASK_DIR/RecordingBar.swift" "$TASK_DIR/LocalTranscription.swift" -o "$TASK_APP/Contents/MacOS/worktablet"
mkdir -p "$TASK_APP/Contents/Resources/daily/tools" "$TASK_APP/Contents/Resources/agent"
cp "$PROJECT_DIR"/daily/tools/*.js "$TASK_APP/Contents/Resources/daily/tools/"
cp "$PROJECT_DIR"/daily/package.json "$TASK_APP/Contents/Resources/daily/"
cp "$PROJECT_DIR"/agent/{index,models,context,tools,loop,knowledge,store,native,actions,tasks,scheduler,planner,verifier,budget}.js "$PROJECT_DIR"/agent/{package.json,system.md} "$TASK_APP/Contents/Resources/agent/"
mkdir -p "$TASK_APP/Contents/Resources/agent/skills"
cp "$PROJECT_DIR"/agent/skills/*.md "$TASK_APP/Contents/Resources/agent/skills/"
mkdir -p "$PROJECT_DIR/build"
xcrun swiftc "${TASK_FLAGS[@]}" -swift-version 5 -target "$(uname -m)-apple-macos14.0" -module-cache-path /tmp/zhixu-swift-module-cache "$PROJECT_DIR/agent/Knowledge.swift" -o "$PROJECT_DIR/build/ZhixuKnowledge"
cp "$PROJECT_DIR/build/ZhixuKnowledge" "$TASK_APP/Contents/MacOS/"
codesign --force --sign - "$TASK_APP/Contents/MacOS/ZhixuKnowledge"
cp "$PROJECT_DIR"/daily/public/* "$TASK_APP/Contents/Resources/daily/"
mkdir -p "$TASK_APP/Contents/Resources/pet"
cp "$TASK_DIR/pet/idle.png" "$TASK_DIR/pet/drag.png" "$TASK_APP/Contents/Resources/pet/"
cp -R "$TASK_DIR/vendor" "$TASK_DIR/NoteDrop.js" "$TASK_DIR/Markdown.js" "$TASK_DIR/AgentChat.js" "$TASK_DIR/AgentChat.html" "$TASK_DIR/TextGesture.js" "$TASK_APP/Contents/Resources/"
python3 "$PROJECT_DIR/scripts/build_wifi_import.py"
python3 "$TASK_DIR/package_runtime.py" "$TASK_APP"
TASK_APP_PATH="$TASK_APP" python3 - <<'PY'
import os,plistlib,re
from pathlib import Path
app=Path(os.environ['TASK_APP_PATH'])
config=Path.home()/'Library/Application Support/ZhixuLibrary/server.host'
host=config.read_text().strip() if config.exists() else '127.0.0.1'
if not re.fullmatch(r'[A-Za-z0-9.-]+',host): raise ValueError('Invalid server.host')
info={'CFBundleIconFile':'worktablet.icns','CFBundleName':'worktablet','CFBundleDisplayName':'worktablet','CFBundleIdentifier':os.environ.get('ZHIXU_BUNDLE_ID','local.zhixu.workbench'),'CFBundleVersion':'1','CFBundleShortVersionString':'1.0','CFBundleExecutable':'worktablet','CFBundlePackageType':'APPL','LSMinimumSystemVersion':'14.0','NSHighResolutionCapable':True,'NSAppTransportSecurity':{'NSAllowsArbitraryLoadsInWebContent':True,'NSExceptionDomains':{host:{'NSExceptionAllowsInsecureHTTPLoads':True}}},'WorkspaceURL':os.environ.get('ZHIXU_WORKSPACE_URL',f'http://{host}:2333/')}
info['NSBluetoothAlwaysUsageDescription']='与已配对的眼镜连接，接收照片和语音。'
info['NSLocalNetworkUsageDescription']='通过本地 Wi-Fi 接收眼镜发送的照片和录音。'
(app/'Contents/Info.plist').write_bytes(plistlib.dumps(info))
PY
codesign --force --sign - "$TASK_APP"
codesign --verify --deep --strict "$TASK_APP"
printf 'Built %s\n' "$TASK_APP"
