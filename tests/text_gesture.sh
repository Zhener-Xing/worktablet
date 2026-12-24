#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
mkdir -p build
swiftc -D ZHIXU_QA -swift-version 5 -target "$(uname -m)-apple-macos14.0" -module-cache-path /tmp/zhixu-swift-module-cache \
  notebook/desktop/{PetBubble,RecordingBar,LocalTranscription,QuestionSession,AgentChat,AgentRunner,SelectionCrop,CloudSession,DoubaoSelection,ScreenInk,BoxSelection,NoteDrop,PhotoShelf}.swift tests/text_gesture.swift -o build/text-gesture-test
python3 - <<'PY'
import functools, http.server, subprocess, threading
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory="notebook")
with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
    threading.Thread(target=server.serve_forever,daemon=True).start()
    subprocess.run(["build/text-gesture-test", f"http://127.0.0.1:{server.server_port}/"], check=True,timeout=75)
PY
