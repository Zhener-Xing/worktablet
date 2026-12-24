#pragma once
#include <cstdint>
#include "esp_pm.h"

enum gpio_num_t {
  GPIO_NUM_10 = 10, GPIO_NUM_11, GPIO_NUM_12, GPIO_NUM_13, GPIO_NUM_14, GPIO_NUM_15,
  GPIO_NUM_16, GPIO_NUM_17, GPIO_NUM_18, GPIO_NUM_38 = 38, GPIO_NUM_39, GPIO_NUM_40,
  GPIO_NUM_41, GPIO_NUM_42, GPIO_NUM_47 = 47, GPIO_NUM_48
};
enum gpio_mode_t { GPIO_MODE_DISABLE, GPIO_MODE_OUTPUT };
constexpr int GPIO_PULLUP_DISABLE = 0, GPIO_PULLDOWN_DISABLE = 0, GPIO_INTR_DISABLE = 0;
struct gpio_config_t {
  uint64_t pin_bit_mask;
  gpio_mode_t mode;
  int pull_up_en, pull_down_en, intr_type;
};
esp_err_t gpio_config(const gpio_config_t*);
esp_err_t gpio_set_level(gpio_num_t, uint32_t);
esp_err_t gpio_hold_en(gpio_num_t);
esp_err_t gpio_hold_dis(gpio_num_t);
void gpio_deep_sleep_hold_en();
void gpio_deep_sleep_hold_dis();
