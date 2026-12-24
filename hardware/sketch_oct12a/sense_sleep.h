#pragma once
#include <initializer_list>
#include <stdint.h>
#include "driver/gpio.h"
#include "esp_rom_gpio.h"
#include "soc/gpio_sig_map.h"

// XIAO ESP32-S3 Sense shares the main 3V3 rail. No pin here switches power.
// Use the same wiring for the drivers and sleep. D1/EXT0 is never held.
namespace SensePins {
constexpr gpio_num_t xclk = GPIO_NUM_10, micClk = GPIO_NUM_42, micData = GPIO_NUM_41;
constexpr gpio_num_t sda = GPIO_NUM_40, scl = GPIO_NUM_39;
constexpr gpio_num_t vsync = GPIO_NUM_38, href = GPIO_NUM_47, pclk = GPIO_NUM_13;
constexpr gpio_num_t data[] = {GPIO_NUM_15, GPIO_NUM_17, GPIO_NUM_18, GPIO_NUM_16,
                               GPIO_NUM_14, GPIO_NUM_12, GPIO_NUM_11, GPIO_NUM_48};

// Park clocks low and make data/control lines high impedance without internal
// pulls. On wake, preload that same state BEFORE releasing each pad's latch.
// A failure on one pin must not skip the others or strand the CPU awake.
inline uint64_t park(bool hold) {
  uint64_t errors = 0;
  auto apply = [&](gpio_num_t pin, bool clock) {
    gpio_config_t config = {};
    config.pin_bit_mask = 1ULL << pin;
    config.mode = clock ? GPIO_MODE_OUTPUT : GPIO_MODE_DISABLE;
    config.pull_up_en = GPIO_PULLUP_DISABLE;
    config.pull_down_en = GPIO_PULLDOWN_DISABLE;
    config.intr_type = GPIO_INTR_DISABLE;
    if (clock) {
      if (gpio_set_level(pin, 0) != ESP_OK) {
        errors |= config.pin_bit_mask;
        return;
      }
      esp_rom_gpio_connect_out_signal(pin, SIG_GPIO_OUT_IDX, false, false);
    }
    if (gpio_config(&config) != ESP_OK ||
        (hold ? gpio_hold_en(pin) : gpio_hold_dis(pin)) != ESP_OK) {
      errors |= config.pin_bit_mask;
    }
  };
  apply(xclk, true);
  apply(micClk, true);
  for (auto pin : data) apply(pin, false);
  for (auto pin : {sda, scl, vsync, href, pclk, micData}) apply(pin, false);
  // ESP32-S3 digital pads also need the deep-sleep hold enable.
  if (hold) gpio_deep_sleep_hold_en();
  else gpio_deep_sleep_hold_dis();
  return errors;
}
}  // namespace SensePins
