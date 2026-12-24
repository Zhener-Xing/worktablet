#include "../hardware/sketch_oct12a/camera_standby.h"
#include <cassert>
#include <cstdio>
#include <initializer_list>

static int control, drive, width, height, writes;
static bool failWrite, stuck;

static int readReg(sensor_t*, int reg, int mask) {
  assert(mask == ((reg == 0x3808 || reg == 0x380a) ? 0xffff : 0xff));
  switch (reg) {
    case 0x3008: return control;
    case 0x302c: return drive;
    case 0x3808: return width;
    case 0x380a: return height;
    default: assert(false); return -1;
  }
}

static int writeReg(sensor_t*, int reg, int mask, int value) {
  assert(reg == 0x3008 && mask == 0x40 && (value == 0 || value == 0x40));
  ++writes;
  if (failWrite) return -1;
  if (!stuck) control = (control & ~mask) | value;
  return 0;
}

int main() {
  sensor_t sensor = {{OV5640_PID}, readReg, writeReg};
  control = 2; drive = 0x02; width = 2592; height = 1944;
  for (int n = 0; n < 256; ++n) {
    assert(requestCameraStandby(&sensor) && control == 0x42);
    assert(wakeOv5640(&sensor, true) && control == 2);
  }
  assert(writes == 512);
  writes = 0;
  for (int bad : {-1, 0x02, 0x40, 0xc2, 0xff}) {
    control = bad;
    assert(!wakeOv5640(&sensor, true));
  }
  control = 0x42;
  for (int bad : {-1, 0x40, 0x80, 0xc0, 0xff}) {
    drive = bad;
    assert(!wakeOv5640(&sensor, true));
  }
  drive = 0x02;
  width = 2560;
  assert(!wakeOv5640(&sensor, true));
  width = 2592; height = 1920;
  assert(!wakeOv5640(&sensor, true));
  height = 1944;
  sensor.id.PID = OV3660_PID;
  assert(!wakeOv5640(nullptr, true) && !wakeOv5640(&sensor, true));
  assert(writes == 0);
  sensor.id.PID = OV5640_PID;
  failWrite = true;
  assert(!wakeOv5640(&sensor, true));
  failWrite = false; stuck = true;
  assert(!wakeOv5640(&sensor, true));
  stuck = false; width = 2560; height = 1920;
  assert(wakeOv5640(&sensor, false));

  const uint8_t bytes[] = {0xff, 0xd8, 1, 2, 3, 0xff, 0xd9};
  assert(completeCameraJpeg(bytes, sizeof(bytes)));
  assert(!completeCameraJpeg(nullptr, 8));
  assert(!completeCameraJpeg(bytes + 1, sizeof(bytes) - 1));
  for (size_t n = 0; n < sizeof(bytes); ++n) assert(!completeCameraJpeg(bytes, n));
  const int64_t start = 1LL << 34;
  CameraFrameGate gate(start, 2, 0);
  assert(!gate.accept(start - 1, true));
  assert(!gate.accept(start, false));
  assert(!gate.accept(start + 1, true));
  assert(!gate.accept(start + 2, true));
  assert(!gate.accept(start + 3, false));
  assert(gate.accept(start + 4, true));
  CameraFrameGate cold(start, 3, 1200);
  for (int i = 0; i < 3; ++i) assert(!cold.accept(start + 100000 * i, true));
  assert(!cold.accept(start + 1199999, true));
  assert(cold.accept(start + 1200000, true));
  std::puts("OV5640 standby/wake cycles, failure handling and fresh JPEG selection passed.");
}
