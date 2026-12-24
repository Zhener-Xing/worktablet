#include "../hardware/sketch_oct12a/camera_drive.h"
#include <cassert>
#include <cstdio>
#include <initializer_list>

static int regValue, reads, writes, writeResult, readback;

static int getReg(sensor_t*, int reg, int mask) {
  assert(reg == 0x302c && mask == 0xff);
  return ++reads == 1 || readback == -2 ? regValue : readback;
}

static int setReg(sensor_t*, int reg, int mask, int value) {
  assert(reg == 0x302c && mask == 0xc0 && value == 0);
  ++writes;
  if (!writeResult) regValue = (regValue & ~mask) | (value & mask);
  return writeResult;
}

static sensor_t fakeSensor(int initial, int pid = OV5640_PID) {
  regValue = initial;
  reads = writes = writeResult = 0;
  readback = -2;
  return {{static_cast<uint16_t>(pid)}, getReg, setReg};
}

int main() {
  // Include the firmware's 0xc3 default and changing low 6 bits.
  for (int initial = 0; initial < 0xff; ++initial) {
    auto sensor = fakeSensor(initial);
    assert(configureOv5640Drive1x(&sensor));
    assert(regValue == (initial & 0x3f) && reads == 2 && writes == 1);
  }
  auto sensor = fakeSensor(0xc3);
  for (int init = 0; init < 3; ++init) {
    regValue = 0xc3;  // simulate the driver's reset table on each start
    assert(configureOv5640Drive1x(&sensor) && regValue == 0x03);
  }
  assert(reads == 6 && writes == 3);

  for (int bad : {-1, 0xff, 0x100}) {
    sensor = fakeSensor(bad);
    assert(!configureOv5640Drive1x(&sensor) && writes == 0);
  }
  for (int bad : {-1, 0xff, 0xc3, 0x43, 0x83, 0x02, 0x00}) {
    sensor = fakeSensor(0xc3);
    readback = bad;
    assert(!configureOv5640Drive1x(&sensor));
  }
  sensor = fakeSensor(0xc3);
  writeResult = -1;
  assert(!configureOv5640Drive1x(&sensor) && reads == 1 && writes == 1);
  for (int pid : {0, OV3660_PID, 0x2640}) {
    sensor = fakeSensor(0xc3, pid);
    assert(!configureOv5640Drive1x(&sensor) && !reads && !writes);
  }
  assert(!configureOv5640Drive1x(nullptr));
  sensor = fakeSensor(0xc3);
  sensor.get_reg = nullptr;
  assert(!configureOv5640Drive1x(&sensor) && !writes);
  sensor = fakeSensor(0xc3);
  sensor.set_reg = nullptr;
  assert(!configureOv5640Drive1x(&sensor) && !reads);
  std::puts("OV5640 1x drive and readback fault tests passed.");
}
