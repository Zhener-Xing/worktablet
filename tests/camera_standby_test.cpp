#include "../hardware/sketch_oct12a/camera_standby.h"
#include <cassert>
#include <cstdio>
#include <initializer_list>

static int readCount, writeCount, before, after, writeResult;
static int readRegister(sensor_t*, int reg, int mask) {
  assert(reg == 0x3008 && mask == 0xff);
  return readCount++ == 0 ? before : after;
}
static int writeRegister(sensor_t*, int reg, int mask, int value) {
  assert(reg == 0x3008 && mask == 0x40 && value == 0x40);
  ++writeCount;
  return writeResult;
}
static sensor_t makeSensor(int pid, int initial, int readback, int writeError = 0) {
  readCount = writeCount = 0;
  before = initial; after = readback; writeResult = writeError;
  return {{static_cast<uint16_t>(pid)}, readRegister, writeRegister};
}
int main() {
  for (int pid : {OV3660_PID, OV5640_PID}) {
    assert(supportsCameraStandby(pid));
    auto sensor = makeSensor(pid, 0x02, 0x42);
    assert(requestCameraStandby(&sensor));
    assert(readCount == 2 && writeCount == 1);
    sensor = makeSensor(pid, 0x42, 0x42); // 重复收尾允许已经待机。
    assert(requestCameraStandby(&sensor));
    sensor = makeSensor(pid, 0x12, 0x52); // 保留其他控制位。
    assert(requestCameraStandby(&sensor));
    for (int badRead : {-1, 0xff, 0x82, 0x100}) {
      sensor = makeSensor(pid, badRead, 0x42);
      assert(!requestCameraStandby(&sensor) && writeCount == 0);
    }
    for (int badReadback : {-1, 0xff, 0x02, 0x40, 0xc2}) {
      sensor = makeSensor(pid, 0x02, badReadback);
      assert(!requestCameraStandby(&sensor));
    }
    sensor = makeSensor(pid, 0x02, 0x42, -1);
    assert(!requestCameraStandby(&sensor) && readCount == 1);
    assert(!requestCameraStandby(nullptr));
    sensor = makeSensor(pid, 0x02, 0x42);
    sensor.get_reg = nullptr;
    assert(!requestCameraStandby(&sensor));
    sensor = makeSensor(pid, 0x02, 0x42);
    sensor.set_reg = nullptr;
    assert(!requestCameraStandby(&sensor));
  }
  for (int pid : {0, 0x2642, 0xffff}) {
    auto sensor = makeSensor(pid, 0x02, 0x42);
    assert(!supportsCameraStandby(pid));
    assert(!requestCameraStandby(&sensor) && readCount == 0 && writeCount == 0);
  }
  std::puts("Camera standby fault tests passed.");
}
