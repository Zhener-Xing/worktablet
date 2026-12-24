#pragma once
#include <cstdint>

constexpr int OV3660_PID = 0x3660;
constexpr int OV5640_PID = 0x5640;
struct sensor_t {
  struct { uint16_t PID; } id;
  int (*get_reg)(sensor_t*, int, int);
  int (*set_reg)(sensor_t*, int, int, int);
};
