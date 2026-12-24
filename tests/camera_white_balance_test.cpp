#include "../hardware/sketch_oct12a/camera_white_balance.h"
#include <cassert>
#include <cstdio>
#include <initializer_list>

static int registers[4], writes, reads, failWrite, failRead, badRead;
static int slot(int reg) {
  assert(reg >= 0x3400 && reg <= 0x3406 && reg % 2 == 0);
  return (reg - 0x3400) / 2;
}
static int getRegister(sensor_t*, int reg, int mask) {
  assert(mask == (reg == 0x3406 ? 0xff : 0xffff));
  if (reads++ == failRead) return badRead;
  return registers[slot(reg)] & mask;
}
static int setRegister(sensor_t*, int reg, int mask, int value) {
  if (writes++ == failWrite) return -1;
  int& target = registers[slot(reg)];
  target = (target & ~mask) | (value & mask);
  return 0;
}
static sensor_t makeSensor() {
  for (int& value : registers) value = 0x400;
  registers[3] = 0;
  writes = reads = 0;
  failWrite = failRead = -1;
  badRead = -1;
  return {{OV5640_PID}, getRegister, setRegister};
}
int main() {
  auto sensor = makeSensor();
  assert(configureOv5640WhiteBalance(&sensor, 0x480, 0x410, 0x390));
  assert(registers[0] == 0x480 && registers[1] == 0x410 && registers[2] == 0x390 && registers[3] == 1);
  assert(configureOv5640WhiteBalance(&sensor, 0x480, 0x410, 0x390)); // Repeat initialization.
  for (int failure = 0; failure < 4; ++failure) {
    sensor = makeSensor();
    failWrite = failure;
    assert(!configureOv5640WhiteBalance(&sensor, 0x480, 0x410, 0x390));
    assert(writes == failure + 1); // Stop at the failed write.
    for (int wrong : {-1, 0xff, 0xffff, 0}) {
      sensor = makeSensor();
      failRead = failure;
      badRead = wrong;
      assert(!configureOv5640WhiteBalance(&sensor, 0x480, 0x410, 0x390));
      assert(writes == failure + 1); // Do not continue after unverified readback.
    }
  }
  for (int invalid : {0, 0x1000, 0xffff}) {
    sensor = makeSensor();
    assert(!configureOv5640WhiteBalance(&sensor, invalid, 0x410, 0x390));
    assert(!configureOv5640WhiteBalance(&sensor, 0x480, invalid, 0x390));
    assert(!configureOv5640WhiteBalance(&sensor, 0x480, 0x410, invalid));
    assert(writes == 0 && reads == 0);
  }
  sensor = makeSensor();
  sensor.id.PID = OV3660_PID;
  assert(!configureOv5640WhiteBalance(&sensor, 0x480, 0x410, 0x390) && writes == 0);
  assert(!configureOv5640WhiteBalance(nullptr, 0x480, 0x410, 0x390));
  sensor = makeSensor();
  sensor.get_reg = nullptr;
  assert(!configureOv5640WhiteBalance(&sensor, 0x480, 0x410, 0x390));
  sensor = makeSensor();
  sensor.set_reg = nullptr;
  assert(!configureOv5640WhiteBalance(&sensor, 0x480, 0x410, 0x390));
  std::puts("Camera white balance verification tests passed.");
}
