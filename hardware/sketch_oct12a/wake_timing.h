#pragma once
#include "esp_sleep.h"
#include "esp_private/esp_clk.h"
#include "hal/rtc_cntl_ll.h"
#include "soc/rtc.h"

// Timestamp before the bootloader so D1 timing includes camera + BLE startup.
// Only RTC memory and the inline S3 register read are used by the wake stub.
namespace WakeTiming {
static RTC_DATA_ATTR volatile uint64_t wakeTicks = 0;

static void RTC_IRAM_ATTR markWake() {
  wakeTicks = rtc_cntl_ll_get_rtc_time();
  esp_default_wake_deep_sleep();
}

inline void arm() {
  wakeTicks = 0;
  esp_set_deep_sleep_wake_stub(markWake);
}

inline uint32_t sinceWakeMs() {
  const uint64_t start = wakeTicks;
  const uint64_t now = rtc_cntl_ll_get_rtc_time();
  if (!start || now <= start) return 0;
  return rtc_time_slowclk_to_us(now - start, esp_clk_slowclk_cal_get()) / 1000;
}
}  // namespace WakeTiming
