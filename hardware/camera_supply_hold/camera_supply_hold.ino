// worktablet camera supply hold — software mitigation only.
//
// XIAO ESP32-S3 Sense has NO MCU-controlled camera load switch:
//   pin_pwdn = -1, pin_reset = -1 (same as Espressif CAMERA_MODEL_XIAO_ESP32S3).
// Sense expansion 3V3/AVDD/DOVDD stay powered whenever USB/battery powers the
// mainboard with the expansion attached. This sketch cannot cut that rail.
//
// What this does:
//   - never calls esp_camera_init / SCCB / BLE / Wi-Fi / SD
//   - holds XCLK (GPIO10) low so the sensor is not clocked by firmware
//   - leaves camera data/SCCB pins as floating inputs (no pulls)
//   - blinks LED_BUILTIN (GPIO21, active-low) and prints a heartbeat
//
// Flash ONLY after the expansion board is cool to the touch, USB/battery still
// disconnected until then. Prefer mainboard-only first. If heat returns with
// the expansion attached under this sketch, stop power and inspect hardware.

#include "esp_system.h"
#include "esp_sleep.h"
#include "driver/gpio.h"
#include "esp_rom_gpio.h"
#include "soc/gpio_sig_map.h"

constexpr char FIRMWARE_VERSION[] = "2026-11-19-supply-hold-1";
constexpr uint8_t CAMERA_XCLK_PIN = 10;
constexpr uint8_t CAMERA_INPUT_PINS[] = {15, 17, 18, 16, 14, 12, 11, 48, 38, 47, 13, 40, 39};
constexpr uint32_t HEARTBEAT_MS = 1000;

void holdCameraClockLow() {
  gpio_set_level(static_cast<gpio_num_t>(CAMERA_XCLK_PIN), 0);
  esp_rom_gpio_connect_out_signal(CAMERA_XCLK_PIN, SIG_GPIO_OUT_IDX, false, false);
  gpio_set_direction(static_cast<gpio_num_t>(CAMERA_XCLK_PIN), GPIO_MODE_OUTPUT);
}

void setup() {
  Serial.begin(115200);
  Serial.setTxTimeoutMs(0);

  for (uint8_t pin : CAMERA_INPUT_PINS) {
    gpio_reset_pin(static_cast<gpio_num_t>(pin));
  }
  holdCameraClockLow();

  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(LED_BUILTIN, HIGH);
  setCpuFrequencyMhz(80);

  Serial.printf(
      "worktablet %s: camera driver=OFF XCLK=GPIO%u/LOW radios=OFF; "
      "PWDN/RESET unused (-1); Sense 3V3 supply still ON if expansion is attached.\n",
      FIRMWARE_VERSION, (unsigned)CAMERA_XCLK_PIN);
}

void loop() {
  static uint32_t sequence = 0;
  ++sequence;
  digitalWrite(LED_BUILTIN, (sequence & 1) ? LOW : HIGH);
  Serial.printf(
      "supply-hold heartbeat=%lu uptime=%lu ms reset=%d PSRAM=%s free_heap=%lu "
      "(sensor rail not software-switchable)\n",
      (unsigned long)sequence, (unsigned long)millis(), (int)esp_reset_reason(),
      psramFound() ? "OK" : "MISSING", (unsigned long)ESP.getFreeHeap());
  delay(HEARTBEAT_MS);
}
