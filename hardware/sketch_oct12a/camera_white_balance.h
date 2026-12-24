#pragma once
#include "esp_camera.h"

// OV5640 manual RGB gains are 12-bit values in 0x3400..0x3405.
// Verify full register values so failed reads (including 0xff) cannot pass.
inline bool configureOv5640WhiteBalance(sensor_t* sensor, uint16_t red, uint16_t green, uint16_t blue) {
  if (!sensor || sensor->id.PID != OV5640_PID || !sensor->set_reg || !sensor->get_reg ||
      red == 0 || green == 0 || blue == 0 || red > 0x0fff || green > 0x0fff || blue > 0x0fff) return false;
  if (sensor->set_reg(sensor, 0x3406, 0x01, 0x01) != 0 ||
      sensor->get_reg(sensor, 0x3406, 0xff) != 0x01) return false;
  const uint16_t values[][2] = {{0x3400, red}, {0x3402, green}, {0x3404, blue}};
  for (const auto& value : values) {
    if (sensor->set_reg(sensor, value[0], 0xffff, value[1]) != 0 ||
        sensor->get_reg(sensor, value[0], 0xffff) != value[1]) return false;
  }
  return true;
}
