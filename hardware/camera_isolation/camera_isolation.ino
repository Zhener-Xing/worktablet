// XIAO ESP32S3 Sense 软件隔离：不初始化相机、SCCB、BLE、Wi-Fi 或 SD。
// 先拆下 Sense 扩展板烧录。若扩展板明显发烫，断电检查，不要持续通电测试。
// 本程序不能切断扩展板电源，也不能测量温度或电压。
#include "esp_system.h"
#include "esp_sleep.h"
#include "driver/gpio.h"
#include "esp_rom_gpio.h"
#include "soc/gpio_sig_map.h"

constexpr uint8_t CAMERA_XCLK_PIN = 10;
constexpr uint8_t CAMERA_INPUT_PINS[] = {15, 17, 18, 16, 14, 12, 11, 48, 38, 47, 13, 40, 39};

void setup() {
  Serial.begin(115200); // 不等待串口，排除 while(!Serial) 卡住。
  Serial.setTxTimeoutMs(0); // 串口无人读取或USB异常时，也不能阻塞诊断闪灯。
  for (uint8_t pin : CAMERA_INPUT_PINS) {
    gpio_reset_pin(static_cast<gpio_num_t>(pin)); // 输入，无内部上下拉。
  }
  gpio_set_level(static_cast<gpio_num_t>(CAMERA_XCLK_PIN), 0);
  esp_rom_gpio_connect_out_signal(CAMERA_XCLK_PIN, SIG_GPIO_OUT_IDX, false, false);
  gpio_set_direction(static_cast<gpio_num_t>(CAMERA_XCLK_PIN), GPIO_MODE_OUTPUT);
  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(LED_BUILTIN, HIGH);
  setCpuFrequencyMhz(80);
}

void loop() {
  static uint32_t sequence = 0;
  ++sequence;
  digitalWrite(LED_BUILTIN, (sequence & 1) ? LOW : HIGH);
  Serial.printf("worktablet isolation 2026-11-18-2: heartbeat=%lu uptime=%lu ms reset=%d wake=%d PSRAM=%s free_heap=%lu; camera=OFF XCLK=LOW radios=OFF (sensor supply still ON)\n",
                (unsigned long)sequence, (unsigned long)millis(), (int)esp_reset_reason(),
                (int)esp_sleep_get_wakeup_cause(), psramFound() ? "OK" : "MISSING",
                (unsigned long)ESP.getFreeHeap());
  delay(1000);
}
