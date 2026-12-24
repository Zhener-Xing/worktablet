#!/bin/bash
set -euo pipefail

task_root="$(cd "$(dirname "$0")/.." && pwd)"
task_cli="${WORKTABLET_ARDUINO_CLI:-/Applications/Arduino IDE.app/Contents/Resources/app/lib/backend/resources/arduino-cli}"
task_sdk="${WORKTABLET_ESP32_SDK:-$task_root/build/v5-power/lib-builder/out/tools/esp32-arduino-libs/esp32s3}"
task_build="${WORKTABLET_FIRMWARE_BUILD:-/private/tmp/worktablet-welded-power-build}"
task_fqbn="esp32:esp32:XIAO_ESP32S3:PSRAM=opi,CDCOnBoot=default"

if [[ $# -ne 0 && ( $# -ne 2 || "$1" != "--upload" ) ]]; then
  echo 'Usage: bash scripts/build_firmware.sh [--upload /dev/cu.usbmodem...]' >&2
  exit 2
fi
if [[ ! -x "$task_cli" ]]; then
  echo 'Arduino CLI not found. Set WORKTABLET_ARDUINO_CLI to its executable path.' >&2
  exit 1
fi
task_config="$task_sdk/qio_opi/include/sdkconfig.h"
while IFS='=' read -r option value; do
  [[ "$option" == CONFIG_* && "$value" == y ]] || continue
  if [[ ! -f "$task_config" ]] || ! /usr/bin/grep -q "^#define $option 1$" "$task_config"; then
    echo "Missing $option. Set WORKTABLET_ESP32_SDK to the S3 SDK built with scripts/esp32s3-power.defaults." >&2
    exit 1
  fi
done < "$task_root/scripts/esp32s3-power.defaults"
"$task_cli" compile --fqbn "$task_fqbn" \
  --build-property "compiler.sdk.path=$task_sdk" \
  --build-path "$task_build" "$task_root/hardware/sketch_oct12a"

if [[ $# -eq 2 ]]; then
  "$task_cli" upload --fqbn "$task_fqbn" --port "$2" \
    --input-dir "$task_build" "$task_root/hardware/sketch_oct12a"
else
  echo "Firmware compiled: $task_build"
  echo 'Not uploaded. Pass --upload followed by the board port to compile and upload.'
fi
