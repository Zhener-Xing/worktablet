#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
folder="$(mktemp -d)"
trap 'rm -rf "$folder"' EXIT
say -v Tingting -o "$folder/source.wav" --file-format=WAVE --data-format=LEI16@16000 '今天天气很好。我们正在测试眼镜的语音识别功能。'
# Strip the speech synthesizer's extra metadata to match the board's 44-byte header.
python3 - "$folder" <<'PY'
import pathlib, sys, wave
folder = pathlib.Path(sys.argv[1])
with wave.open(str(folder/'source.wav')) as src, wave.open(str(folder/'fixture.wav'),'wb') as out:
    assert src.getnframes() > 0
    out.setparams(src.getparams())
    out.writeframes(src.readframes(src.getnframes()))
PY
c++ -std=c++17 tests/voice_encoder.cpp -o "$folder/encoder"
"$folder/encoder" < "$folder/fixture.wav" > "$folder/voice.frames"
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14.0" notebook/desktop/{PetBubble,RecordingBar,LocalTranscription}.swift tests/transcription_panel.swift -o "$folder/panel-test"
"$folder/panel-test" "$folder/fixture.wav"
