// Minimal forever blink for Seeed XIAO ESP32-S3 yellow/orange LED.
// LED_BUILTIN is GPIO 21 on this board (active-low: LOW=on, HIGH=off).
#include "esp_system.h"

constexpr uint8_t YELLOW_LED_PIN = LED_BUILTIN;  // 21 on XIAO_ESP32S3
constexpr uint32_t BLINK_MS = 500;

void setup() {
  Serial.begin(115200);
  Serial.setTxTimeoutMs(0);  // never stall blink on unread USB serial
  pinMode(YELLOW_LED_PIN, OUTPUT);
  digitalWrite(YELLOW_LED_PIN, HIGH);  // off
  Serial.printf("worktablet led_blink_forever: pin=%u active_low period=%lums\n",
                (unsigned)YELLOW_LED_PIN, (unsigned long)BLINK_MS);
}

void loop() {
  static uint32_t sequence = 0;
  ++sequence;
  const bool on = (sequence & 1) != 0;
  digitalWrite(YELLOW_LED_PIN, on ? LOW : HIGH);
  Serial.printf("blink=%lu led=%s uptime=%lu ms\n",
                (unsigned long)sequence, on ? "ON" : "OFF",
                (unsigned long)millis());
  delay(BLINK_MS);
}
