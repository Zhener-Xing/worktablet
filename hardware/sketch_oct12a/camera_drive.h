#pragma once
#include "esp_camera.h"

// The driver reloads the default register table on every camera init.
// Seeed OV5640 heat optimization: change only output drive bits 7:6.
// https://wiki.seeedstudio.com/xiao_esp32s3_camera_usage/#ov5640-heat-optimization
inline bool configureOv5640Drive1x(sensor_t* sensor) {
  if (!sensor || sensor->id.PID != OV5640_PID || !sensor->get_reg || !sensor->set_reg) return false;
  constexpr int reg = 0x302c;
  constexpr int driveMask = 0xc0;
  const int before = sensor->get_reg(sensor, reg, 0xff);
  // SCCB may report a failed byte read as 0xff. Never use that to set other bits.
  if (before < 0 || before >= 0xff) return false;
  if (sensor->set_reg(sensor, reg, driveMask, 0x00) != 0) return false;
  return sensor->get_reg(sensor, reg, 0xff) == (before & ~driveMask);
}
