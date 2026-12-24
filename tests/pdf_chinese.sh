#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
mkdir -p build
swiftc -parse-as-library -swift-version 5 -target "$(uname -m)-apple-macos14.0" -module-cache-path /tmp/zhixu-swift-module-cache tests/pdf_chinese.swift -o build/test-pdf-chinese
python3 notebook/desktop/package_workspace.py build/workspace-chinese.html
build/test-pdf-chinese build/workspace-chinese.html build/pdf-chinese.png
