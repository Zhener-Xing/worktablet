#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
mkdir -p build
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14.0" -module-cache-path /tmp/zhixu-swift-module-cache notebook/desktop/DesktopPet.swift tests/desktop_pet.swift -o build/pet-native-test
build/pet-native-test "${1:-$PWD/notebook/desktop/pet}"
