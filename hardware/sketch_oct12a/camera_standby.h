#pragma once
#include <stddef.h>
#include "esp_camera.h"

enum class CameraState : uint8_t { Off, Active, Standby };

inline bool supportsCameraStandby(uint16_t pid) {
  return pid == OV3660_PID || pid == OV5640_PID;
}

// 必须在驱动销毁、XCLK 停止以前调用。
// OV3660 / OV5640 的 SYSTEM_CTRL0(0x3008) bit6 均为软件待机。
// https://github.com/espressif/esp32-camera/blob/master/sensors/private_include/ov5640_regs.h
inline bool requestCameraStandby(sensor_t* sensor) {
  constexpr int control = 0x3008;
  constexpr int powerDown = 0x40;
  if (!sensor || !supportsCameraStandby(sensor->id.PID) || !sensor->get_reg || !sensor->set_reg) return false;
  const int before = sensor->get_reg(sensor, control, 0xff);
  // 某些 SCCB_Read16 版本把读取失败的 -1 转成 uint8_t 的 0xff。
  // 不能只检查 bit6，否则会把总线错误误判为已待机；bit7 是软件复位。
  if (before < 0 || before > 0xff || (before & 0x80)) return false;
  if (sensor->set_reg(sensor, control, powerDown, powerDown) != 0) return false;
  return sensor->get_reg(sensor, control, 0xff) == (before | powerDown);
}

// XCLK must already be running. Do not wake a sensor that lost its state
// (e.g. a power interruption or a reset to the default high output drive).
inline bool wakeOv5640(sensor_t* sensor, bool native5mp) {
  if (!sensor || sensor->id.PID != OV5640_PID || !sensor->get_reg || !sensor->set_reg) return false;
  const int before = sensor->get_reg(sensor, 0x3008, 0xff);
  if (before != 0x42) return false;
  const int drive = sensor->get_reg(sensor, 0x302c, 0xff);
  if (drive < 0 || drive > 0x3f) return false;
  if (native5mp && (sensor->get_reg(sensor, 0x3808, 0xffff) != 2592 ||
                    sensor->get_reg(sensor, 0x380a, 0xffff) != 1944)) return false;
  return sensor->set_reg(sensor, 0x3008, 0x40, 0) == 0 &&
         sensor->get_reg(sensor, 0x3008, 0xff) == 0x02;
}

inline bool completeCameraJpeg(const uint8_t* data, size_t len) {
  return data && len >= 4 && data[0] == 0xff && data[1] == 0xd8 &&
         data[len - 2] == 0xff && data[len - 1] == 0xd9;
}

// The driver timestamps the start of a frame. Queued frames predating
// wake-up do not qualify even as exposure-settling frames.
class CameraFrameGate {
 public:
  CameraFrameGate(int64_t startUs, uint8_t skip, uint32_t settleMs)
      : start_(startUs), earliest_(startUs + int64_t(settleMs) * 1000), skip_(skip) {}

  bool accept(int64_t frameUs, bool completeJpeg) {
    if (frameUs < start_ || !completeJpeg) return false;
    if (skip_) {
      --skip_;
      return false;
    }
    return frameUs >= earliest_;
  }
 private:
  const int64_t start_, earliest_;
  uint8_t skip_;
};
