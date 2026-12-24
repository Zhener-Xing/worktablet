#include "../hardware/sketch_oct12a/sense_sleep.h"
#include <cassert>
#include <cstdio>

static uint64_t low, routed, configured, held;
static bool deepHold;
static int failHold = -1;
constexpr uint64_t bit(unsigned pin) { return 1ULL << pin; }
constexpr uint64_t clocks = bit(10) | bit(42);

esp_err_t gpio_set_level(gpio_num_t pin, uint32_t level) {
  assert((clocks & bit(pin)) && level == 0);
  low |= bit(pin);
  return ESP_OK;
}
void esp_rom_gpio_connect_out_signal(uint32_t pin, uint32_t signal, bool inv, bool oeInv) {
  assert((low & bit(pin)) && signal == SIG_GPIO_OUT_IDX && !inv && !oeInv);
  routed |= bit(pin);
}
esp_err_t gpio_config(const gpio_config_t* config) {
  const auto mask = config->pin_bit_mask;
  assert(mask && !(mask & (mask-1)) && !(configured & mask));
  assert(!config->pull_up_en && !config->pull_down_en && !config->intr_type);
  if (mask & clocks) assert(config->mode == GPIO_MODE_OUTPUT && (mask & routed));
  else assert(config->mode == GPIO_MODE_DISABLE);
  configured |= mask;
  return ESP_OK;
}
esp_err_t gpio_hold_en(gpio_num_t pin) {
  assert(configured & bit(pin));
  if (pin == failHold) return ESP_ERR_INVALID_STATE;
  held |= bit(pin);
  return ESP_OK;
}
esp_err_t gpio_hold_dis(gpio_num_t pin) {
  assert(configured & bit(pin));
  held &= ~bit(pin);
  return ESP_OK;
}
void gpio_deep_sleep_hold_en() { deepHold = true; }
void gpio_deep_sleep_hold_dis() { deepHold = false; }

int main() {
  uint64_t expected = clocks;
  for (auto pin : {15,17,18,16,14,12,11,48,38,47,13,40,39,41}) expected |= bit(pin);
  for (bool sleep : {false,true,false,true,false}) {
    configured = routed = low = 0;
    assert(SensePins::park(sleep) == 0);
    assert(deepHold == sleep && held == (sleep ? expected : 0));
    assert(configured == expected && routed == clocks && low == clocks);
  }
  configured = routed = low = 0;
  failHold = 42;
  assert(SensePins::park(true) == bit(42));
  assert(deepHold && held == (expected & ~bit(42)));
  std::puts("Sense sleep pad tests passed.");
}
