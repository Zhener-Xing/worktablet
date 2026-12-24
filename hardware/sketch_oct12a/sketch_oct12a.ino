// XIAO ESP32S3 Sense：D0 短按拍照、按住半秒录音，松手停止，最多20秒。
// D1 长按两秒松手深睡、短按唤醒；加密蓝牙实时语音，Wi-Fi 补传完整录音。
// 板型 XIAO_ESP32S3；PSRAM 选 OPI PSRAM；USB CDC On Boot 选 Enabled。
#include "esp_camera.h"
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLE2902.h>
#include <BLESecurity.h>
#include <atomic>
#include <time.h>
#include "esp_sleep.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_system.h"
#include "esp_log.h"
#include "driver/rtc_io.h"
#include "driver/gpio.h"
#include "soc/gpio_reg.h"
#include "soc/soc.h"
#include "esp_rom_gpio.h"
#include "soc/gpio_sig_map.h"
#include "button_gesture.h"
#include "power_policy.h"
#include "sense_sleep.h"
#include "wake_timing.h"
#include "activity_power.h"
#include "camera_drive.h"
#include "camera_standby.h"
#include "camera_white_balance.h"
#include "wifi_photo.h"
#include "receiver_session.h"
#include "local_recorder.h"
#include "voice_stream.h"
#include "pending_recording.h"
#include "esp_bt.h"
#if defined(CONFIG_NIMBLE_ENABLED)
#include "nimble/nimble_port.h"
#include "host/ble_hs_mbuf.h"
#endif

constexpr char FIRMWARE_VERSION[] = "ov5640-d0-d1-v5-power-1x";

constexpr char SERVICE_UUID[] = "19b10000-e8f2-537e-4f6c-d104768a1214";
constexpr char PHOTO_UUID[] = "19b10005-e8f2-537e-4f6c-d104768a1214";
constexpr char CONTROL_UUID[] = "19b10006-e8f2-537e-4f6c-d104768a1214";
constexpr char WIFI_CONFIG_UUID[] = "19b10007-e8f2-537e-4f6c-d104768a1214";
constexpr char WIFI_STATUS_UUID[] = "19b10008-e8f2-537e-4f6c-d104768a1214";
// 两个外接常开自复位按钮各接 GND，板载 BOOT(GPIO0) 仅保留下载功能。
constexpr uint8_t MEDIA_BUTTON_PIN = D0;
constexpr uint8_t POWER_BUTTON_PIN = D1;
static_assert(MEDIA_BUTTON_PIN == 1 && POWER_BUTTON_PIN == 2, "Select XIAO ESP32S3 for D0/D1 wiring");
constexpr uint32_t DEBOUNCE_MS = 35;
constexpr uint32_t AUTO_SLEEP_MS = 10000;
constexpr bool KEEP_BLE_CONNECTED = true; // false 可恢复原来的空闲10秒深度休眠。
constexpr uint32_t CONNECT_TIMEOUT_MS = 30000;
constexpr uint32_t IDLE_CPU_MHZ = 80;
constexpr uint32_t ACTIVE_CPU_MHZ = 240;
constexpr uint8_t CAMERA_XCLK_PIN = SensePins::xclk;
constexpr uint8_t CAMERA_WARMUP_FRAMES = 3;
constexpr uint8_t CAMERA_RESUME_FRAMES = 2;
constexpr uint32_t OV5640_SETTLE_MS = 1200; // 重新初始化后持续取帧，给 AEC/AWB 调整时间。
constexpr bool FLIP_VERTICAL = true;       // 相对驱动默认方向修正上下倒置。
constexpr bool MIRROR_HORIZONTAL = false;  // 保留默认左右方向，避免文字被镜像。
constexpr int JPEG_QUALITY = 6;            // 比原来的 10 少压缩；照片大小和传输时间会增加。
constexpr int OV3660_EXPOSURE_LEVEL = -2; // 保留原 int(-2.5) 实际使用的 -2。
constexpr int OV5640_EXPOSURE_LEVEL = -2; // 保留自动曝光，降低目标亮度，减少投影白底小字过曝。
constexpr int OV5640_WB_MODE = 3; // 场景校准关闭时使用此预设；0=自动，3=Office。
constexpr bool OV5640_SCENE_WHITE_BALANCE = true; // 当前教室参考校准；关闭后使用上面的预设。
constexpr uint16_t OV5640_WB_RED = 0x0510;
constexpr uint16_t OV5640_WB_GREEN = 0x0410;
constexpr uint16_t OV5640_WB_BLUE = 0x0500;
constexpr uint32_t PACKET_INTERVAL_MS = 1; // 给加密链路释放发送缓冲的机会；仍按实际队列背压。
constexpr uint32_t NOTIFY_RETRY_TIMEOUT_MS = 2000; // 大图/加密链路可短时拥塞，不在250ms就丢弃整张。
constexpr uint32_t SEND_TIMEOUT_MS = 90000;
constexpr size_t MAX_PHOTO_BYTES = 512 * 1024;

BLEServer* bleServer = nullptr;
BLECharacteristic* photoCharacteristic = nullptr;
#if defined(CONFIG_BLUEDROID_ENABLED)
BLE2902* photoSubscription = nullptr;
#endif
std::atomic<bool> subscribed{false};
std::atomic<bool> connected{false};
std::atomic<bool> restartAdvertising{false};
std::atomic<bool> captureRequested{false};
std::atomic<bool> busy{false};
std::atomic<bool> recordingRequested{false}, recordingActive{false}, recordingHeld{false};
std::atomic<bool> notificationAccepted{false};
std::atomic<int> notificationStatus{0};
std::atomic<uint32_t> notificationCode{0};
std::atomic<int64_t> captureRequestedAtUs{0};
std::atomic<uint16_t> connectionId{0};
std::atomic<uint32_t> connectionGeneration{0};
CameraState cameraState = CameraState::Off;
bool native5mpEnabled = true; // 完整尺寸 JPEG 不可用时，仅在启动阶段回退到驱动的2560×1920。
bool cameraFault = false; // 故障后禁止本次运行中再次启动相机，断电检查后复位。
bool systemReady = false;
bool bluetoothReady = false;
std::atomic<bool> sleepRequested{false};
std::atomic<bool> powerButtonReleased{true};
std::atomic<bool> allButtonsReleased{true};
std::atomic<bool> buttonActivity{false};
RTC_DATA_ATTR SleepSession sleepSession = {};
int64_t previousSleepSeconds = -1;
uint64_t releaseErrors = 0;
esp_sleep_wakeup_cause_t bootWake = ESP_SLEEP_WAKEUP_UNDEFINED;
uint32_t readyAtMs = 0, wakeReadyMs = 0;
std::atomic<uint32_t> firstSubscribeAtMs{0}, firstVoiceAtMs{0};
std::atomic<uint32_t> lightSleeps{0}, lightSleepMs{0};
bool autoLightSleep = false, irqButtons = false;
SemaphoreHandle_t loopEvent = nullptr;
LinkPower linkPower;
std::atomic<uint32_t> irqStartUs{0}, lastButtonDispatchUs{0};
RTC_DATA_ATTR uint32_t previousIdleMs = 0, previousIdleCount = 0;
PowerPolicy powerPolicy(AUTO_SLEEP_MS, CONNECT_TIMEOUT_MS);
TaskHandle_t buttonTaskHandle = nullptr;
GlassButtons buttons(DEBOUNCE_MS);
ActivityPower activityPower;
LocalRecorder localRecorder;
PendingRecording pendingRecording;
char audioTransferId[33] = {};
uint8_t pendingMeterId[16] = {};
std::atomic<uint32_t> meterPeer{0};
const char* wifiCurrentState = "disabled";
WifiPhotoTransport wifiPhotos;
WifiConfigAssembler wifiAssembler;
WifiPhotoConfig pendingWifiConfig;
BLECharacteristic* wifiStatusCharacteristic = nullptr;
portMUX_TYPE wifiConfigMux = portMUX_INITIALIZER_UNLOCKED;
std::atomic<bool> wifiConfigPending{false}, wifiSessionLost{false};
uint32_t pendingWifiGeneration = 0;
std::atomic<uint32_t> voicePeer{0};
std::atomic<bool> voiceConfirmed{false};
bool lastVoiceDelivered = false;
uint8_t waitingVoiceId[16] = {};
bool awaitingVoice = false; // Protected by wifiConfigMux with waitingVoiceId.

void setWifiStatus(const char* state) {
  wifiCurrentState = state;
  if (!wifiStatusCharacteristic) return;
  static String lastIp;
  if (WiFi.status() == WL_CONNECTED) lastIp = WiFi.localIP().toString();
  else if (!strcmp(state, "disabled") || !strcmp(state, "joining")) lastIp = "";
  String value = String("{\"state\":\"") + state + "\",\"firmware\":\"" + FIRMWARE_VERSION +
                 "\",\"ip\":\"" + lastIp + "\",\"aps\":" + String(wifiPhotos.scannedAps()) +
                 ",\"targetAps\":" + String(wifiPhotos.targetAps()) +
                 ",\"audioState\":\"" + (recordingActive.load() ? "recording" : pendingRecording.state()) +
                 "\",\"audioBytes\":" + String(localRecorder.size()) + ",\"voiceStream\":1,\"psk64\":true}";
  wifiStatusCharacteristic->setValue(value);
}

class WifiConfigCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* characteristic) override {
    String value = characteristic->getValue();
    // Reserved encrypted writes for live audio capability and durable-save ACK.
    if (value.length() == 2 && value[0] == 5 && value[1] == 1) {
      voicePeer.store(connectionGeneration.load());
      if (!firstVoiceAtMs.load()) firstVoiceAtMs.store(uint32_t(esp_timer_get_time() / 1000));
      characteristic->setValue("");
      return;
    }
    if (value.length() == 17 && value[0] == 4) {
      portENTER_CRITICAL(&wifiConfigMux);
      if (awaitingVoice && voicePeer.load() == connectionGeneration.load() &&
          !memcmp(waitingVoiceId,value.c_str()+1,16)) voiceConfirmed.store(true);
      portEXIT_CRITICAL(&wifiConfigMux);
      characteristic->setValue("");
      return;
    }
    WifiPhotoConfig config;
    if (wifiAssembler.receive(reinterpret_cast<const uint8_t*>(value.c_str()), value.length(), millis(), config)) {
      portENTER_CRITICAL(&wifiConfigMux);
      pendingWifiConfig = config;
      pendingWifiGeneration = connectionGeneration.load();
      meterPeer.store(pendingWifiGeneration);
      wifiConfigPending.store(true);
      portEXIT_CRITICAL(&wifiConfigMux);
    }
    characteristic->setValue(""); // Never retain credential bytes in a readable GATT value.
  }
};

void pollButtons(bool allowCapture);
void enterDeepSleep(SleepMode mode);

constexpr gpio_num_t buttonPins[] = {GPIO_NUM_1, GPIO_NUM_2};
static_assert(MEDIA_BUTTON_PIN == buttonPins[0] && POWER_BUTTON_PIN == buttonPins[1]);

void IRAM_ATTR buttonInterrupt(void* context) {
  gpio_intr_disable(static_cast<gpio_num_t>(reinterpret_cast<uintptr_t>(context)));
  irqStartUs.store(uint32_t(esp_timer_get_time()), std::memory_order_relaxed);
  BaseType_t wake = pdFALSE;
  vTaskNotifyGiveFromISR(buttonTaskHandle, &wake);
  if (wake) portYIELD_FROM_ISR();
}

void disarmButtonWake() {
  for (auto pin : buttonPins) {
    gpio_intr_disable(pin);
    gpio_wakeup_disable(pin);
    gpio_isr_handler_remove(pin);
  }
  irqButtons = false;
}

bool armButtonWake() {
#if !CONFIG_GPIO_CTRL_FUNC_IN_IRAM
  // A stock Arduino SDK can put gpio_intr_disable in flash. Never invoke
  // that implementation from the camera's IRAM GPIO interrupt service.
  return false;
#endif
  // The camera can already own the shared ISR service. Never uninstall it.
  esp_err_t rc = gpio_install_isr_service(ESP_INTR_FLAG_IRAM);
  if (rc != ESP_OK && rc != ESP_ERR_INVALID_STATE) return false;
  for (auto pin : buttonPins) {
    if (gpio_wakeup_enable(pin, GPIO_INTR_LOW_LEVEL) != ESP_OK ||
        gpio_isr_handler_add(pin, buttonInterrupt, reinterpret_cast<void*>(uintptr_t(pin))) != ESP_OK) {
      disarmButtonWake();
      return false;
    }
  }
  if (esp_sleep_enable_gpio_wakeup() != ESP_OK) {
    disarmButtonWake();
    return false;
  }
  irqButtons = true;
  return true;
}

void buttonTask(void*) {
  // Use the same active-low level for wake and IRQ. While a key is down,
  // mask its interrupt and sample through debounce, hold and release.
  ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
  for (;;) {
    const uint32_t irqAt = irqStartUs.exchange(0);
    if (irqAt) lastButtonDispatchUs = uint32_t(esp_timer_get_time()) - irqAt;
    pollButtons(!busy.load());
    if (irqButtons && allButtonsReleased.load()) {
      for (auto pin : buttonPins) gpio_intr_enable(pin);
      ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    } else {
      vTaskDelay(pdMS_TO_TICKS(10));
    }
  }
}

#if CONFIG_PM_LIGHT_SLEEP_CALLBACKS
esp_err_t IRAM_ATTR onLightSleepExit(int64_t sleptUs, void*) {
  // Ignore sub-millisecond overhead (including quick rejected entries).
  if (sleptUs >= 1000) {
    lightSleeps.fetch_add(1, std::memory_order_relaxed);
    lightSleepMs.fetch_add(uint32_t(sleptUs / 1000), std::memory_order_relaxed);
  }
  return ESP_OK;
}
#endif

void setCpuSpeed(uint32_t mhz) {
  if (!setCpuFrequencyMhz(mhz)) Serial.printf("CPU frequency change to %u MHz failed.\n", mhz);
}

void configureIdlePower() {
  bool allowLightSleep = false;
#if CONFIG_PM_ENABLE && CONFIG_FREERTOS_USE_TICKLESS_IDLE && CONFIG_BT_CTRL_MODEM_SLEEP && CONFIG_BT_CTRL_MAIN_XTAL_PU_DURING_LIGHT_SLEEP
  // 必须使用带这些配置的SDK；不能用普通 esp_light_sleep_start() 保持BLE连接。
  esp_err_t radioError = esp_bt_sleep_enable();
  allowLightSleep = radioError == ESP_OK && irqButtons;
  if (radioError != ESP_OK) Serial.printf("BLE modem sleep unavailable: %s\n", esp_err_to_name(radioError));
#endif
  esp_err_t error = activityPower.begin(allowLightSleep);
  if (error == ESP_OK) {
    autoLightSleep = allowLightSleep;
#if CONFIG_PM_LIGHT_SLEEP_CALLBACKS
    esp_pm_sleep_cbs_register_config_t callbacks = {};
    callbacks.exit_cb = onLightSleepExit;
    esp_err_t cbError = esp_pm_light_sleep_register_cbs(&callbacks);
    if (cbError != ESP_OK) Serial.printf("Light sleep telemetry unavailable: %d\n", cbError);
#endif
    Serial.println(allowLightSleep
                       ? "Idle power: automatic light sleep + BLE modem sleep enabled; BLE stays connected."
                       : "Idle power: dynamic CPU scaling enabled; automatic light sleep unavailable.");
  } else {
    Serial.printf("Idle power: PM unavailable (%s); using camera standby + 80MHz CPU.\n", esp_err_to_name(error));
    setCpuSpeed(IDLE_CPU_MHZ);
  }
}

bool beginActivePower(bool boost = true) {
  if (!activityPower.enabled()) {
    setCpuSpeed(boost ? ACTIVE_CPU_MHZ : IDLE_CPU_MHZ);
    return true;
  }
  esp_err_t error = activityPower.acquire(boost);
  if (error == ESP_OK) return true;
  // 获取第二把锁失败时也尝试清理，不能让下一次拍照一直锁住。
  activityPower.release();
  Serial.printf("Cannot protect camera from automatic sleep: %s\n", esp_err_to_name(error));
  return false;
}

void endActivePower() {
  if (activityPower.enabled()) {
    esp_err_t error = activityPower.release();
    if (error != ESP_OK) Serial.printf("Power lock release failed: %s\n", esp_err_to_name(error));
  } else {
    setCpuSpeed(IDLE_CPU_MHZ);
  }
}

// S3 的 XCLK 由 LCD_CAM 生成。保留驱动时只切换输出矩阵，不重置 LCD_CAM。
bool routeCameraClock(bool run) {
  static_assert(CAMERA_XCLK_PIN == 10, "Update GPIO matrix readback for the new XCLK pin");
  const gpio_num_t pin = static_cast<gpio_num_t>(CAMERA_XCLK_PIN);
  const uint32_t source = run ? CAM_CLK_IDX : SIG_GPIO_OUT_IDX;
  const bool low = gpio_set_level(pin, 0) == ESP_OK;
  const bool output = gpio_set_direction(pin, GPIO_MODE_OUTPUT) == ESP_OK;
  esp_rom_gpio_connect_out_signal(pin, source, false, false);
  return low && output && REG_GET_FIELD(GPIO_FUNC10_OUT_SEL_CFG_REG, GPIO_FUNC10_OUT_SEL) == source;
}

// 只有驱动尚未关闭时才需要归还帧。已停钟后不能再访问 SCCB。
bool releaseCameraDriver(bool standbyOk) {
  bool released = true;
  if (cameraState != CameraState::Off) {
    released = esp_camera_deinit() == ESP_OK;
    cameraState = CameraState::Off;
  }
  pinMode(CAMERA_XCLK_PIN, OUTPUT);
  const bool gated = routeCameraClock(false);
  if (!standbyOk || !released || !gated) {
    Serial.printf("Camera shutdown unverified: standby=%d deinit=%d gate=%d. Capture locked.\n",
                  standbyOk, released, gated);
    cameraFault = true;
    systemReady = false;
    return false;
  }
  return true;
}

bool stopCamera() {
  const bool stopped = cameraState != CameraState::Active ||
                       requestCameraStandby(esp_camera_sensor_get());
  return releaseCameraDriver(stopped);
}

bool resumeCamera() {
  if (cameraFault || cameraState != CameraState::Standby) return false;
  if (!routeCameraClock(true)) return releaseCameraDriver(false);
  delay(5);
  if (!wakeOv5640(esp_camera_sensor_get(), native5mpEnabled)) {
    // 写入后读回失败时，传感器可能已经开始工作。先尝试待机，再解除输出。
    requestCameraStandby(esp_camera_sensor_get());
    return releaseCameraDriver(false);
  }
  cameraState = CameraState::Active;
  return true;
}

bool finishCameraCycle(camera_fb_t* frame) {
  sensor_t* sensor = esp_camera_sensor_get();
  const bool retain = !cameraFault && sensor && sensor->id.PID == OV5640_PID;
  // 单缓冲模式下先握住最后一帧，防止停钟时 DMA 已经开始下一帧。
  const bool stopped = requestCameraStandby(sensor);
  if (stopped && retain) {
    delay(2);
    const bool gated = routeCameraClock(false);
    if (frame) esp_camera_fb_return(frame);
    if (!gated) return releaseCameraDriver(false);
    cameraState = CameraState::Standby;
    return true;
  }
  if (frame) esp_camera_fb_return(frame);
  return releaseCameraDriver(stopped);
}

// 回调由蓝牙任务调用：只更新状态，拍照和发送在 loop 中完成。
class ConnectionCallbacks : public BLEServerCallbacks {
#if defined(CONFIG_BLUEDROID_ENABLED)
  void onConnect(BLEServer* server, esp_ble_gatts_cb_param_t* param) override {
    connectionId.store(param->connect.conn_id);
#else
  void onConnect(BLEServer* server, ble_gap_conn_desc* desc) override {
    connectionId.store(desc->conn_handle);
    // Let the central finish its initial interval/encryption procedures. An
    // immediate competing interval request produced status 42 and a controller
    // connection-update assertion on this SDK. Tune interval at capture/end only.
    int dataError = ble_gap_set_data_len(desc->conn_handle, 251, 2120);
    int phyError = ble_gap_set_prefered_le_phy(desc->conn_handle, BLE_GAP_LE_PHY_2M_MASK,
                                              BLE_GAP_LE_PHY_2M_MASK, 0);
    Serial.printf("BLE fast link requests: DLE=%d, PHY2M=%d\n", dataError, phyError);
#endif
    connectionGeneration.fetch_add(1);
    // 保留按键/唤醒请求，交给主循环等待订阅；连接事件不取消拍照。
    subscribed.store(false);
#if defined(CONFIG_BLUEDROID_ENABLED)
    photoSubscription->setNotifications(false);
#endif
    connected.store(true);
  }
  void onDisconnect(BLEServer*) override {
    wifiAssembler.reset();
    wifiSessionLost.store(true);
    connected.store(false);
    connectionGeneration.fetch_add(1);
    subscribed.store(false);
#if defined(CONFIG_BLUEDROID_ENABLED)
    photoSubscription->setNotifications(false);
#endif
    restartAdvertising.store(true);
  }
#if defined(CONFIG_NIMBLE_ENABLED)
  void onConnParamsUpdate(uint16_t handle, uint16_t interval, uint16_t latency,
                          uint16_t timeout, uint8_t status) override {
    Serial.printf("BLE interval updated: %u x1.25ms, status=%u\n", interval, status);
  }
#endif
};

class PhotoCallbacks : public BLECharacteristicCallbacks {
#if defined(CONFIG_NIMBLE_ENABLED)
  void onSubscribe(BLECharacteristic*, ble_gap_conn_desc* desc, uint16_t value) override {
    if (desc->conn_handle == connectionId.load()) {
      subscribed.store((value & 1) != 0);
      if ((value & 1) && !firstSubscribeAtMs.load())
        firstSubscribeAtMs.store(uint32_t(esp_timer_get_time() / 1000));
    }
  }
#endif
  void onStatus(BLECharacteristic*, Status status, uint32_t code) override {
    // 只表示本地蓝牙栈接受了小包，不是电脑保存确认。
    notificationAccepted.store(status == SUCCESS_NOTIFY);
    notificationStatus.store(status);
    notificationCode.store(code);
  }
};

class ControlCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* characteristic) override {
    String value = characteristic->getValue();
    if (value.length() == 1 && static_cast<uint8_t>(value[0]) == 0xff &&
        connected.load() && !busy.load()) {
      captureRequestedAtUs.store(esp_timer_get_time());
      captureRequested.store(true); // 兼容 Mac 发来的单拍命令 FF。
    }
  }
};

bool initCamera() {
  if (cameraFault || cameraState != CameraState::Off) {
    Serial.println("Camera start blocked: fault latched or driver already active. Disconnect power and inspect hardware.");
    return false;
  }
  if (!psramFound()) {
    Serial.println("PSRAM not found. Select Tools > PSRAM > OPI PSRAM.");
    cameraFault = true;
    return false;
  }
  camera_config_t config = {};
  // XIAO ESP32S3 Sense 的固定接线；替换的 OV5640 模块仍须兼容此针序。
  config.pin_pwdn = -1;
  config.pin_reset = -1;
  config.pin_xclk = CAMERA_XCLK_PIN;
  config.pin_sccb_sda = SensePins::sda;
  config.pin_sccb_scl = SensePins::scl;
  config.pin_d0 = SensePins::data[0];
  config.pin_d1 = SensePins::data[1];
  config.pin_d2 = SensePins::data[2];
  config.pin_d3 = SensePins::data[3];
  config.pin_d4 = SensePins::data[4];
  config.pin_d5 = SensePins::data[5];
  config.pin_d6 = SensePins::data[6];
  config.pin_d7 = SensePins::data[7];
  config.pin_vsync = SensePins::vsync;
  config.pin_href = SensePins::href;
  config.pin_pclk = SensePins::pclk;
  config.xclk_freq_hz = 20000000;
  config.ledc_timer = LEDC_TIMER_0;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.pixel_format = PIXFORMAT_JPEG;
  // OV5640 原生 2592×1944；驱动对 OV3660 自动限制为其最大 QXGA。
  config.frame_size = FRAMESIZE_5MP;
  config.jpeg_quality = JPEG_QUALITY; // 数值越小质量越高，文件通常也越大。
  config.fb_location = CAMERA_FB_IN_PSRAM;
  config.fb_count = 1;
  config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  config.jpeg_buffer_size = 1024 * 1024; // JPEG容量独立于驱动可能裁小的尺寸表，照片发送上限仍512KiB。
  Serial.println("Camera stage: esp_camera_init begin (OV3660 or OV5640 / 20MHz XCLK / request 2592x1944).");
  esp_err_t error = esp_camera_init(&config);
  if (error != ESP_OK) {
    Serial.printf("Camera init failed: 0x%x (%s). Capture locked until reset.\n", error, esp_err_to_name(error));
    if (error == ESP_ERR_NOT_SUPPORTED) {
      Serial.println("Driver did not initialize a supported JPEG sensor; this happens BEFORE the application PID check. Check driver probe logs, module pinout, connector and power.");
    }
    cameraFault = true;
    stopCamera(); // 驱动自行清理失败路径；这里始终解除 XCLK 外设输出并拉低。
    return false;
  }
  cameraState = CameraState::Active; // 驱动已存在，即使 sensor_get 异常也必须走统一清理。
  sensor_t* sensor = esp_camera_sensor_get();
  if (!sensor) {
    Serial.println("Camera sensor unavailable.");
    cameraFault = true;
    stopCamera();
    return false;
  }
  Serial.printf("Camera stage: sensor PID=0x%04x; supported OV3660=0x%04x / OV5640=0x%04x.\n", sensor->id.PID, OV3660_PID, OV5640_PID);
  if (!supportsCameraStandby(sensor->id.PID)) {
    Serial.println("This standby implementation requires an OV3660 or OV5640 camera.");
    cameraFault = true;
    stopCamera();
    return false;
  }
  const bool ov5640 = sensor->id.PID == OV5640_PID;
  if (ov5640) {
    if (!configureOv5640Drive1x(sensor)) {
      Serial.println("OV5640 1x output drive not verified. Capture locked.");
      cameraFault = true;
      stopCamera();
      return false;
    }
    Serial.println("OV5640 output drive verified: 1x (0x302C bits 7:6 = 00).");
  }
  // 两个方向分别控制。实拍确认：需要上下反转，但不需要再左右镜像。
  int vertical = sensor->status.vflip ^ static_cast<int>(FLIP_VERTICAL);
  int horizontal = sensor->status.hmirror ^ static_cast<int>(MIRROR_HORIZONTAL);
  if (sensor->set_vflip(sensor, vertical) != 0 ||
      sensor->set_hmirror(sensor, horizontal) != 0) {
    Serial.println("Camera orientation settings failed.");
    cameraFault = true;
    stopCamera();
    return false;
  }
  if (ov5640 && native5mpEnabled) {
    // 公开 raw-resolution 接口：完整有效区，取消旧驱动32/16像素边缘裁切与缩放。
    // 保留官方4:3行/帧时序2844/1968；原生有效区偏移16/4。
    if (!sensor->set_res_raw || !sensor->get_reg ||
        sensor->set_res_raw(sensor, 0, 0, 2623, 1951, 16, 4, 2844, 1968, 2592, 1944, false, false) != 0 ||
        sensor->get_reg(sensor, 0x3808, 0xffff) != 2592 ||
        sensor->get_reg(sensor, 0x380a, 0xffff) != 1944) {
      Serial.println("OV5640 native resolution write/readback failed.");
      cameraFault = true;
      stopCamera();
      return false;
    }
    sensor->status.framesize = FRAMESIZE_5MP; // 仅在真实输出寄存器验证后更新帧描述。
  }
  const int exposure = ov5640 ? OV5640_EXPOSURE_LEVEL : OV3660_EXPOSURE_LEVEL;
  if (ov5640 &&
      (!sensor->set_whitebal || !sensor->set_wb_mode || !sensor->set_awb_gain ||
       !sensor->set_exposure_ctrl || !sensor->set_gain_ctrl ||
       sensor->set_whitebal(sensor, 1) != 0 ||
       sensor->set_wb_mode(sensor, OV5640_WB_MODE) != 0 ||
       sensor->set_awb_gain(sensor, 1) != 0 ||
       sensor->set_exposure_ctrl(sensor, 1) != 0 ||
       sensor->set_gain_ctrl(sensor, 1) != 0)) {
    Serial.println("OV5640 white balance/automatic exposure configuration failed.");
    cameraFault = true;
    stopCamera();
    return false;
  }
  if (sensor->set_ae_level(sensor, exposure) != 0) {
    Serial.println("Camera exposure settings failed.");
    cameraFault = true;
    stopCamera();
    return false;
  }
  if (ov5640 && OV5640_SCENE_WHITE_BALANCE &&
      !configureOv5640WhiteBalance(sensor, OV5640_WB_RED, OV5640_WB_GREEN, OV5640_WB_BLUE)) {
    Serial.println("OV5640 scene white balance write/readback failed.");
    cameraFault = true;
    stopCamera();
    return false;
  }
  const auto& size = resolution[sensor->status.framesize];
  Serial.printf("Camera configured: %ux%u, JPEG quality %d, flipV=%d, mirrorH=%d, exposure=%d\n",
                (unsigned)size.width, (unsigned)size.height, JPEG_QUALITY, FLIP_VERTICAL, MIRROR_HORIZONTAL, exposure);
  if (ov5640) Serial.printf("OV5640: WB=%s (base mode=%d), AEC/AGC=ON; cold settle=1200ms minimum. AF/lens type not verified.\n",
                           OV5640_SCENE_WHITE_BALANCE ? "classroom RGB calibration" : "driver preset", OV5640_WB_MODE);
  return true;
}

int64_t frameTimeUs(const camera_fb_t* frame) {
  return int64_t(frame->timestamp.tv_sec) * 1000000 + frame->timestamp.tv_usec;
}

camera_fb_t* waitCameraFrame(bool resumed) {
  sensor_t* sensor = esp_camera_sensor_get();
  if (!sensor || cameraState != CameraState::Active) return nullptr;
  const int64_t startUs = esp_timer_get_time();
  const uint32_t settleMs = !resumed && sensor->id.PID == OV5640_PID ? OV5640_SETTLE_MS : 0;
  CameraFrameGate gate(startUs, resumed ? CAMERA_RESUME_FRAMES : CAMERA_WARMUP_FRAMES, settleMs);
  const int64_t deadline = startUs + (resumed ? 1800000LL : 3500000LL);
  while (!sleepRequested.load() && esp_timer_get_time() < deadline) {
    if (!esp_camera_available_frames()) {
      delay(2);
      continue;
    }
    camera_fb_t* frame = esp_camera_fb_get();
    if (!frame) break;
    if (!sleepRequested.load() && esp_timer_get_time() < deadline &&
        gate.accept(frameTimeUs(frame), frame->format == PIXFORMAT_JPEG &&
                    completeCameraJpeg(frame->buf, frame->len))) return frame;
    esp_camera_fb_return(frame);
  }
  return nullptr;
}

void initBluetooth() {
  BLEDevice::init("worktablet");
  BLEDevice::setMTU(247); // 本地上限；发送时仍读取实际协商的 MTU。
  static BLESecurity security;
  security.setAuthenticationMode(ESP_LE_AUTH_REQ_SC_BOND);
  security.setCapability(ESP_IO_CAP_NONE);
  security.setKeySize(16);
  security.setForceAuthentication(false); // Only provisioning requires pairing; BLE photo fallback remains available.
  bleServer = BLEDevice::createServer();
  bleServer->setCallbacks(new ConnectionCallbacks());
  BLEService* service = bleServer->createService(BLEUUID(SERVICE_UUID), 20);
  photoCharacteristic = service->createCharacteristic(
    PHOTO_UUID, BLECharacteristic::PROPERTY_NOTIFY);
#if defined(CONFIG_BLUEDROID_ENABLED)
  photoSubscription = new BLE2902();
  photoCharacteristic->addDescriptor(photoSubscription);
#endif // NimBLE 自动提供通知订阅描述符。
  photoCharacteristic->setCallbacks(new PhotoCallbacks());
  BLECharacteristic* control = service->createCharacteristic(
    CONTROL_UUID, BLECharacteristic::PROPERTY_WRITE);
  control->setCallbacks(new ControlCallbacks());
  BLECharacteristic* wifiConfig = service->createCharacteristic(
    WIFI_CONFIG_UUID, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_ENC);
#if defined(CONFIG_BLUEDROID_ENABLED)
  wifiConfig->setAccessPermissions(ESP_GATT_PERM_WRITE_ENCRYPTED);
#endif
  wifiConfig->setCallbacks(new WifiConfigCallbacks());
  wifiStatusCharacteristic = service->createCharacteristic(WIFI_STATUS_UUID, BLECharacteristic::PROPERTY_READ);
  setWifiStatus("disabled");
  service->start();
  BLEAdvertising* advertising = BLEDevice::getAdvertising();
  advertising->addServiceUUID(SERVICE_UUID);
  advertising->setScanResponse(true);
  advertising->start();
  bluetoothReady = true;
}

bool canSend(uint32_t generation) {
  if (sleepRequested.load()) return false;
#if defined(CONFIG_BLUEDROID_ENABLED)
  subscribed.store(photoSubscription->getNotifications());
#endif
  return connected.load() && connectionGeneration.load() == generation &&
         subscribed.load();
}

bool sendPacket(const uint8_t* packet, size_t length, uint32_t generation) {
  uint32_t started = millis();
  while (canSend(generation)) {
#if defined(CONFIG_NIMBLE_ENABLED)
    // Read the synchronous enqueue result. onStatus also reports asynchronous
    // completions of older packets, so it cannot safely decide whether to retry.
    os_mbuf* buffer = ble_hs_mbuf_from_flat(packet, length);
    int error = buffer ? ble_gatts_notify_custom(connectionId.load(),
                                                 photoCharacteristic->getHandle(), buffer)
                       : BLE_HS_ENOMEM;
    if (error == 0) {
      delay(PACKET_INTERVAL_MS);
      return canSend(generation);
    }
    if ((error != BLE_HS_ENOMEM && error != BLE_HS_EBUSY) || millis() - started >= NOTIFY_RETRY_TIMEOUT_MS) {
      Serial.printf("Notify enqueue failed: %d\n", error);
      return false;
    }
#else
    photoCharacteristic->setValue(packet, length);
    notificationAccepted.store(false);
    notificationStatus.store(-1);
    photoCharacteristic->notify();
    if (notificationAccepted.load()) {
      delay(PACKET_INTERVAL_MS);
      return canSend(generation);
    }
    // 本地栈明确拒绝的小包尚未入队，才能重试；已接受的小包绝不重复发。
    if (notificationStatus.load() != BLECharacteristicCallbacks::ERROR_GATT ||
        millis() - started >= NOTIFY_RETRY_TIMEOUT_MS) {
      Serial.printf("Notify failed: status=%d, code=%lu\n", notificationStatus.load(),
                    (unsigned long)notificationCode.load());
      return false;
    }
#endif
    delay(2);
  }
  return false;
}

bool sendPhoto(const uint8_t* photo, size_t length, uint32_t generation, const uint8_t* captureId) {
  uint16_t mtu = bleServer->getPeerMTU(connectionId.load());
  if (mtu < 23 || !canSend(generation)) return false;
  // ATT 通知占 3 字节，本项目的编号占 2 字节。
  size_t payloadSize = min(static_cast<size_t>(242), static_cast<size_t>(mtu - 5));
  uint32_t packetCount = (length + payloadSize - 1) / payloadSize;
  if (packetCount > 65535) return false; // FFFF 留给结束包。
  Serial.printf("Sending %u bytes, MTU %u, payload %u\n",
                (unsigned)length, mtu, (unsigned)payloadSize);
#if defined(CONFIG_NIMBLE_ENABLED)
  uint8_t txPhy = 0, rxPhy = 0;
  ble_gap_read_le_phy(connectionId.load(), &txPhy, &rxPhy);
  ble_gap_conn_desc description = {};
  ble_gap_conn_find(connectionId.load(), &description);
  Serial.printf("BLE link: interval=%u x1.25ms, txPHY=%u, rxPHY=%u\n",
                description.conn_itvl, txPhy, rxPhy);
#endif
  uint8_t packet[244];
  packet[0] = 0xfe; packet[1] = 0xff; // Optional photo ID; legacy receivers ignore before first data packet.
  memcpy(packet+2, captureId, 16);
  if (!sendPacket(packet, 18, generation)) return false;
  uint16_t packetId = 0;
  uint32_t started = millis();
  for (size_t offset = 0; offset < length; offset += payloadSize) {
    if (millis() - started > SEND_TIMEOUT_MS) return false;
    size_t count = min(payloadSize, length - offset);
    packet[0] = packetId & 0xff;
    packet[1] = packetId >> 8;
    memcpy(packet + 2, photo + offset, count);
    if (!sendPacket(packet, count + 2, generation)) return false;
    ++packetId;
  }
  const uint8_t endPacket[] = {0xff, 0xff};
  return sendPacket(endPacket, sizeof(endPacket), generation);
}

void requestFastLink() {
#if defined(CONFIG_NIMBLE_ENABLED)
  linkPower.observe(connectionGeneration.load(), millis());
  if (connected.load() && linkPower.requestFast(millis()))
    bleServer->updateConnParams(connectionId.load(), 12, 12, 0, 400);
#endif
}

void takeAndSendPhoto() {
  if (!systemReady || sleepRequested || busy.exchange(true)) return;
  uint32_t generation = connectionGeneration.load();
  PhotoReceiverSession receiverSession(generation, connected.load());
  auto transferCancelled = [&receiverSession]() {
    return receiverSession.cancelled(connectionGeneration.load(), connected.load(), sleepRequested.load());
  };
  if (!beginActivePower()) {
    busy.store(false);
    powerPolicy.photoFinished(millis());
    return;
  }
  digitalWrite(LED_BUILTIN, LOW); // 只表示拍摄和保存到内存，不覆盖蓝牙传图。
  requestFastLink();
  uint32_t started = millis();
  int64_t requestedUs = captureRequestedAtUs.load();
  if (requestedUs == 0) requestedUs = esp_timer_get_time();
  uint8_t* photo = nullptr;
  size_t photoLength = 0;
  bool success = false;
  const bool resumed = cameraState == CameraState::Standby;
  if (!sleepRequested.load() && (resumed ? resumeCamera() : initCamera())) {
    sensor_t* sensor = esp_camera_sensor_get();
    camera_fb_t* frame = waitCameraFrame(resumed);
    const int64_t frameUs = frame ? frameTimeUs(frame) : 0;
    Serial.printf("Capture from %s: %lu ms, fresh=%d\n", resumed ? "standby" : "cold",
                  (unsigned long)(millis() - started), frame != nullptr);
    if (!frame && !sleepRequested.load()) {
      cameraFault = true;
      Serial.println("No fresh JPEG. Capture locked until inspection.");
    }
    if (frame && sensor && sensor->id.PID == OV5640_PID && sensor->get_reg) {
      Serial.printf("OV5640 color registers: manual=0x%02x R=0x%04x G=0x%04x B=0x%04x\n",
                    sensor->get_reg(sensor, 0x3406, 0xff), sensor->get_reg(sensor, 0x3400, 0xffff),
                    sensor->get_reg(sensor, 0x3402, 0xffff), sensor->get_reg(sensor, 0x3404, 0xffff));
    }
    if (!sleepRequested.load() && frame && frame->format == PIXFORMAT_JPEG && frame->len > 0 &&
        frame->len <= MAX_PHOTO_BYTES && frameUs >= requestedUs) {
      // 独立 PSRAM 保存照片，待机并归还驱动缓冲后才传输。
      photo = static_cast<uint8_t*>(heap_caps_malloc(frame->len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
      if (photo) {
        photoLength = frame->len;
        memcpy(photo, frame->buf, photoLength);
        Serial.printf("Captured %ux%u, %u bytes\n", (unsigned)frame->width,
                      (unsigned)frame->height, (unsigned)frame->len);
        Serial.printf("Capture timing: request_to_frame=%lu ms, ready=%lu ms\n",
                      (unsigned long)((frameUs - requestedUs) / 1000),
                      (unsigned long)(millis() - started));
      } else {
        Serial.println("Not enough PSRAM for photo copy.");
      }
    } else if (!sleepRequested.load()) {
      Serial.println("Capture failed, wrong format, or photo too large.");
    }
    finishCameraCycle(frame);
  } else if (!sleepRequested.load()) {
    Serial.println("Camera initialization or wake failed.");
  }
  if (cameraFault) systemReady = false;
  digitalWrite(LED_BUILTIN, HIGH);
  Serial.printf("Capture LED off: %lu ms after request; transfer follows.\n",
                (unsigned long)((esp_timer_get_time() - requestedUs) / 1000));
  endActivePower();
  uint8_t captureId[16];
  esp_fill_random(captureId, sizeof(captureId));
  char captureIdHex[33] = {};
  for (size_t i=0; i<sizeof(captureId); ++i) snprintf(captureIdHex+2*i, 3, "%02x", captureId[i]);
  bool wifiDelivered = false;
  if (photo && !cameraFault) {
    if (receiverSession.matches(connectionGeneration.load(), connected.load()) && canSend(generation) &&
        wifiPhotos.enabled(generation) && wifiPhotos.due() && !transferCancelled() && beginActivePower()) {
      wifiDelivered = wifiPhotos.send(photo, photoLength, captureIdHex, transferCancelled, setWifiStatus);
      endActivePower();  // Drop the high-speed TLS lock before waiting for BLE.
      success = wifiDelivered;
    }
    uint32_t waitStarted = millis();
    while (!success && !transferCancelled()) {
      receiverSession.select(connectionGeneration.load(), connected.load());
      generation = receiverSession.generation();
      if (canSend(generation)) break;
      if (millis() - waitStarted >= CONNECT_TIMEOUT_MS) break;
      delay(10);
    }
    if (!success && !transferCancelled() && canSend(generation) && beginActivePower(false)) {
      requestFastLink();
      uint32_t sendStarted = millis();
      success = sendPhoto(photo, photoLength, generation, captureId);
      endActivePower();
      Serial.printf("Transport timing: %lu ms\n", (unsigned long)(millis() - sendStarted));
    }
  }
  heap_caps_free(photo);
  if (sleepRequested.load()) {
    Serial.println("Photo interrupted by sleep request; stopping BLE next.");
  } else if (success) {
    Serial.printf(wifiDelivered ? "Photo saved via WiFi in %lu ms.\n" : "Photo queued to BLE in %lu ms. Check Mac for save result.\n",
                  (unsigned long)(millis() - started));
  } else {
    Serial.println("Photo aborted. Reconnecting so Mac discards partial data.");
    // 不发结束包；断开连接让电脑清理半张照片。
    if (connected.load() && connectionGeneration.load() == generation) {
      bleServer->disconnect(connectionId.load());
    }
  }
  digitalWrite(LED_BUILTIN, HIGH);
  captureRequested.store(false);
  busy.store(false);
  linkPower.busy(millis());
  powerPolicy.photoFinished(millis());
}

void printSleepStatus() {
  const bool woke = esp_reset_reason() == ESP_RST_DEEPSLEEP;
  const auto cause = bootWake;
  Serial.printf("\nWG_SLEEP_STATUS firmware=%s reset=%d wake=%d source=%s mode=%s "
                "session_s=%lld camera_stop=%d hold_errors=0x%llx "
                "release_errors=0x%llx supply=shared_3V3 ready_ms=%lu wake_ready_ms=%lu irq=%d pm=%d auto_ls=%d "
                "ls_count=%lu ls_ms=%lu uptime_ms=%lu irq_task_us=%lu prev_ls_count=%lu prev_ls_ms=%lu\n",
                FIRMWARE_VERSION, (int)esp_reset_reason(), (int)cause,
                !woke ? "reset" : cause == ESP_SLEEP_WAKEUP_EXT0 ? "D1" : "other",
                !woke ? "none" : sleepSession.mode == SleepMode::Manual ? "manual" : "auto",
                (long long)previousSleepSeconds,
                woke ? (int)sleepSession.cameraStopped : -1,
                (unsigned long long)sleepSession.holdErrors, (unsigned long long)releaseErrors,
                (unsigned long)readyAtMs, (unsigned long)wakeReadyMs, irqButtons, activityPower.enabled(), autoLightSleep,
                (unsigned long)lightSleeps.load(), (unsigned long)lightSleepMs.load(),
                (unsigned long)millis(), (unsigned long)lastButtonDispatchUs.load(),
                (unsigned long)previousIdleCount, (unsigned long)previousIdleMs);
#if defined(CONFIG_NIMBLE_ENABLED)
  ble_gap_conn_desc link{};
  if (connected.load() && ble_gap_conn_find(connectionId.load(), &link) == 0)
    Serial.printf("WG_LINK_STATUS interval_us=%lu latency=%u encrypted=%d first_sub_ms=%lu first_voice_ms=%lu\n",
                  (unsigned long)link.conn_itvl * 1250, link.conn_latency, link.sec_state.encrypted,
                  (unsigned long)firstSubscribeAtMs.load(), (unsigned long)firstVoiceAtMs.load());
#endif
}

void setup() {
  bootWake = esp_sleep_get_wakeup_cause();
  // Release only the Sense signals, before either driver can start. Also
  // recover from a reset between latching the pads and entering deep sleep.
  releaseErrors = SensePins::park(false);
  if (releaseErrors) cameraFault = true;
  if (esp_reset_reason() == ESP_RST_DEEPSLEEP) {
    previousSleepSeconds = sleepSession.elapsed(time(nullptr));
  } else {
    sleepSession = {};
    previousIdleMs = previousIdleCount = 0;
  }
  Serial.begin(115200); // 不等待串口窗口，普通 USB 电源供电也能运行。
  Serial.setTxTimeoutMs(0); // 未打开串口时不因 USB 背压阻塞启动或拍照。
  Serial.setDebugOutput(true); // 将相机驱动错误输出到同一 USB 串口。
  // 保留驱动探测结果，区分未识别传感器与应用层型号限制。
  esp_log_level_set("camera", ESP_LOG_INFO);
  esp_log_level_set("ov5640", ESP_LOG_INFO);
  esp_log_level_set("sccb", ESP_LOG_INFO);
  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(LED_BUILTIN, HIGH);
  localRecorder.idlePins(); // No microphone capture or clock until a physical long press.
  rtc_gpio_deinit(static_cast<gpio_num_t>(POWER_BUTTON_PIN)); // 深度休眠唤醒后恢复普通 GPIO。
  pinMode(POWER_BUTTON_PIN, INPUT_PULLUP);
  pinMode(MEDIA_BUTTON_PIN, INPUT_PULLUP);
  Serial.printf("worktablet firmware %s; reset=%d; wake=%d; D1(GPIO%u)=%d, D0(GPIO1)=%d\n",
                FIRMWARE_VERSION, (int)esp_reset_reason(), (int)esp_sleep_get_wakeup_cause(), POWER_BUTTON_PIN,
                digitalRead(POWER_BUTTON_PIN), digitalRead(MEDIA_BUTTON_PIN));
  if (esp_reset_reason() == ESP_RST_BROWNOUT) {
    Serial.println("Brownout reset detected: supply voltage dropped; do not disable brownout protection.");
  }
  stopCamera();
  // EXT0 has already captured D1. Do not wait for another press or its
  // release. GlassButtons::reset ignores a held wake key until released.
  const bool d1Wake = bootWake == ESP_SLEEP_WAKEUP_EXT0;
  if (d1Wake) digitalWrite(LED_BUILTIN, LOW);
  else delay(1000); // Retain cold power-up settling time.
  bool initialized = initCamera();
  camera_fb_t* primed = initialized ? waitCameraFrame(false) : nullptr;
  if (initialized && !primed && !cameraFault && native5mpEnabled && !sleepRequested.load()) {
    // 有些OV5640 JPEG配置不输出1944行的完整帧；只回退一次，保留可工作的5MP档。
    Serial.println("Native 2592x1944 JPEG unavailable; falling back to driver 2560x1920.");
    if (stopCamera()) {
      native5mpEnabled = false;
      initialized = initCamera();
      primed = initialized ? waitCameraFrame(false) : nullptr;
    }
  }
  const bool stopped = primed ? finishCameraCycle(primed) : stopCamera();
  if (!primed) cameraFault = true;
  systemReady = initialized && primed && stopped && !cameraFault;
  if (systemReady) initBluetooth();
  else {
    Serial.println("Camera fault mode: firmware still running, BLE not started. Disconnect power if the camera is hot.");
  }
  if (!bluetoothReady) setCpuSpeed(IDLE_CPU_MHZ);
  buttons.reset(digitalRead(MEDIA_BUTTON_PIN) == LOW, digitalRead(POWER_BUTTON_PIN) == LOW, millis());
  loopEvent = xSemaphoreCreateBinary();
  if (xTaskCreate(buttonTask, "worktabletButton", 4096, nullptr, 1, &buttonTaskHandle) != pdPASS) {
    Serial.println("Button task could not start; reset the board.");
    systemReady = false;
    powerPolicy.photoFinished(millis());
  } else {
    if (!armButtonWake()) Serial.println("Button IRQ unavailable; polling without automatic light sleep.");
    // Keep the gated clocks low and active-low LED off while the CPU naps.
    gpio_sleep_sel_dis(SensePins::xclk);
    gpio_sleep_sel_dis(SensePins::micClk);
    gpio_sleep_sel_dis(static_cast<gpio_num_t>(LED_BUILTIN));
    if (bluetoothReady) configureIdlePower();
    xTaskNotifyGive(buttonTaskHandle);
  }
  if (systemReady) readyAtMs = esp_timer_get_time() / 1000;
  if (systemReady && d1Wake) wakeReadyMs = WakeTiming::sinceWakeMs();
  digitalWrite(LED_BUILTIN, HIGH);
  if (systemReady) Serial.printf("worktablet ready in %lu ms from IDF timer start. D0 tap photo / hold 0.5s audio; D1 hold 2s sleep, tap wake.\n", (unsigned long)readyAtMs);
  printSleepStatus();
}

void pollButtons(bool allowCapture) {
  const bool mediaDown = digitalRead(MEDIA_BUTTON_PIN) == LOW;
  const bool powerDown = digitalRead(POWER_BUTTON_PIN) == LOW;
  const bool canStart = allowCapture && !recordingActive.load() && !sleepRequested.load();
  const auto action = buttons.update(mediaDown, powerDown, canStart, millis());
  const bool powerUp = !powerDown && !buttons.powerPressed();
  const bool bothUp = powerUp && !mediaDown && !buttons.mediaPressed();
  if (!bothUp || action != ButtonAction::None) buttonActivity.store(true);
  // Latch release even if the microphone is still starting.
  if (!buttons.recordingHeld()) recordingHeld.store(false);
  if (action == ButtonAction::Sleep) {
    sleepRequested = true;
    captureRequested.store(false);
    recordingRequested.store(false);
    recordingHeld.store(false);
  } else if (action == ButtonAction::Record) {
    recordingHeld.store(true);
    captureRequested.store(false);
    recordingRequested.store(true);
  } else if (action == ButtonAction::Photo && !recordingRequested.load()) {
    captureRequestedAtUs.store(esp_timer_get_time());
    captureRequested.store(true);
  }
  powerButtonReleased.store(powerUp);
  allButtonsReleased.store(bothUp);
  if (loopEvent && (action != ButtonAction::None || (sleepRequested.load() && powerUp))) xSemaphoreGive(loopEvent);
}

// 0xfffd is outside the JPEG sequence range even at MTU 23. Meter packets
// never retry or wait for BLE buffers on the time-critical microphone path.
void notifyMeter(uint32_t generation, const uint8_t* id, uint8_t tick, uint8_t level) {
  if (!canSend(generation) || generation != meterPeer.load()) return;
  uint8_t packet[20] = {0xfd, 0xff, tick, level};
  memcpy(packet+4, id, 16);
#if defined(CONFIG_NIMBLE_ENABLED)
  ble_gap_conn_desc link = {};
  const auto handle = connectionId.load();
  if (ble_gap_conn_find(handle, &link) || !link.sec_state.encrypted || !canSend(generation)) return;
  os_mbuf* buffer = ble_hs_mbuf_from_flat(packet, sizeof(packet));
  if (buffer) ble_gatts_notify_custom(handle, photoCharacteristic->getHandle(), buffer);
#else
  photoCharacteristic->setValue(packet, sizeof(packet));
  photoCharacteristic->notify();
#endif
}

void recordLocalQuestion() {
  if (!recordingHeld.load() || !systemReady || cameraFault || sleepRequested.load() || busy.exchange(true)) return;
  const uint32_t receiverGeneration = connectionGeneration.load();
  const bool hadReceiver = connected.load();
  recordingActive.store(true);
  captureRequested.store(false);
  powerPolicy.cancelPhoto();
  setWifiStatus(wifiCurrentState);
  // Camera is in standby and Wi-Fi is off; do not use the 240MHz photo power lock.
  bool ready = cameraState != CameraState::Active && WiFi.getMode() == WIFI_OFF && !localRecorder.fault();
  bool saved = false;
  uint8_t id[16]; esp_fill_random(id, sizeof(id));
  size_t metered = 0;
  VoiceStream stream;
  bool live = false;
#if defined(CONFIG_NIMBLE_ENABLED)
  live = ready && hadReceiver && canSend(receiverGeneration) && meterPeer.load() == receiverGeneration &&
         voicePeer.load() == receiverGeneration &&
         bleServer->getPeerMTU(connectionId.load()) >= VoiceStream::packetBytes + 3;
  if (live) requestFastLink();
#endif
  auto notifyVoice = [receiverGeneration](const uint8_t* packet, size_t length) -> bool {
#if defined(CONFIG_NIMBLE_ENABLED)
    const auto handle = connectionId.load();
    ble_gap_conn_desc link = {};
    if (ble_gap_conn_find(handle,&link) || !link.sec_state.encrypted ||
        voicePeer.load() != receiverGeneration || !canSend(receiverGeneration)) return false;
    auto* buffer = ble_hs_mbuf_from_flat(packet,length);
    return buffer && ble_gatts_notify_custom(handle,photoCharacteristic->getHandle(),buffer) == 0;
#else
    return false;
#endif
  };
  if (ready) {
    Serial.printf("Audio: recording, release D0 to stop, max20s, live BLE=%d.\n",live);
    saved = localRecorder.record([]() { return !recordingHeld.load(); },
                                 []() { return sleepRequested.load(); },
                                 [&](uint32_t elapsed, const uint8_t* pcm, size_t bytes) {
      digitalWrite(LED_BUILTIN, (elapsed/250)%2 ? HIGH : LOW);
      if (!hadReceiver) return;
      // Drain from the immutable prefix of the existing PSRAM recording. No waits on I2S.
      if (pcm && live && stream.pump(pcm,bytes,id,notifyVoice))
        stream.pump(pcm,bytes,id,notifyVoice);
      if (!pcm) notifyMeter(receiverGeneration, id, 0, 0);
      else if (bytes >= metered + ShortRecording::meterBytes) {
        const auto level = ShortRecording::meterLevel(pcm + metered, ShortRecording::meterBytes);
        metered += ShortRecording::meterBytes;
        notifyMeter(receiverGeneration, id, metered / ShortRecording::meterBytes, level);
      }
    });
  } else {
    Serial.println("Audio blocked: camera/Wi-Fi active or microphone cleanup fault.");
  }
  digitalWrite(LED_BUILTIN, HIGH);
  recordingActive.store(false);
  recordingRequested.store(false);
  captureRequested.store(false); // Releasing D0 after recording must never take a photo.
  if (saved) Serial.printf("Audio saved locally: id=%lu bytes=%u duration_ms=%lu reason=%s mic_off=%d cpu=%luMHz\n",
      (unsigned long)localRecorder.id(), (unsigned)localRecorder.size(),
      (unsigned long)((localRecorder.size()-ShortRecording::headerBytes)*1000/(ShortRecording::sampleRate*2)),
      localRecorder.reason(), localRecorder.micOff(), (unsigned long)getCpuFrequencyMhz());
  if (saved) {
    memcpy(pendingMeterId,id,sizeof(id));
    for (size_t i=0; i<sizeof(id); ++i) snprintf(audioTransferId+2*i, 3, "%02x", id[i]);
    pendingRecording.remember(receiverGeneration, hadReceiver);
    pendingRecording.observe(connectionGeneration.load(), connected.load());
  }
  bool delivered = false;
  if (live && saved && canSend(receiverGeneration)) {
    const size_t size = localRecorder.size()-ShortRecording::headerBytes;
    const auto* pcm = localRecorder.data()+ShortRecording::headerBytes;
    const uint32_t start = millis();
    while (stream.sent < size && canSend(receiverGeneration) && millis()-start < 320) {
      if (!stream.pump(pcm,size,id,notifyVoice)) delay(2);
    }
    if (stream.sent == size && canSend(receiverGeneration)) {
      stream.finish(id);
      portENTER_CRITICAL(&wifiConfigMux);
      memcpy(waitingVoiceId,id,16);
      voiceConfirmed.store(false);
      awaitingVoice = true;
      portEXIT_CRITICAL(&wifiConfigMux);
      while (canSend(receiverGeneration) && millis()-start < 400 && !notifyVoice(stream.packet,22)) delay(2);
      while (!voiceConfirmed.load() && canSend(receiverGeneration) && millis()-start < 1200) delay(5);
      portENTER_CRITICAL(&wifiConfigMux);
      awaitingVoice = false;
      portEXIT_CRITICAL(&wifiConfigMux);
      delivered = voiceConfirmed.load() && canSend(receiverGeneration);
      if (delivered) pendingRecording.finished(true);
    }
    Serial.printf("Voice stream: %u/%u bytes, ACK=%d\n", (unsigned)stream.sent,(unsigned)size,delivered);
  }
  linkPower.busy(millis());
  if (saved) lastVoiceDelivered = delivered;
  if (hadReceiver && !delivered) {
    const bool readyToUpload = wifiPhotos.enabled(receiverGeneration) && wifiPhotos.due();
    notifyMeter(receiverGeneration, id, !saved ? 252 : readyToUpload ? 251 : 253, metered / ShortRecording::meterBytes);
  }
  setWifiStatus(wifiCurrentState);
  busy.store(false);
  powerPolicy.photoFinished(millis());
}

void sendPendingRecording() {
  const uint32_t generation = pendingRecording.generation();
  const char* previousState = pendingRecording.state();
  pendingRecording.observe(connectionGeneration.load(), connected.load());
  if (strcmp(previousState, pendingRecording.state())) setWifiStatus(wifiCurrentState);
  if (!systemReady || sleepRequested.load() || cameraState == CameraState::Active || wifiConfigPending.load() || !localRecorder.micOff() ||
      !pendingRecording.canSend(connectionGeneration.load(), connected.load(), wifiPhotos.enabled(generation)) ||
      !wifiPhotos.due() || busy.exchange(true)) return;
  bool sent = false;
  pendingRecording.sending();
  setWifiStatus(wifiCurrentState);
  if (beginActivePower()) {
    sent = wifiPhotos.send(localRecorder.data(), localRecorder.size(), audioTransferId, [generation]() {
      return sleepRequested.load() || !connected.load() || connectionGeneration.load() != generation;
    }, setWifiStatus, WifiMedia::Audio);
    endActivePower();
  }
  pendingRecording.finished(sent);
  if (!sent) {
    notifyMeter(generation, pendingMeterId, 253, (localRecorder.size()-ShortRecording::headerBytes)/ShortRecording::meterBytes);
  }
  pendingRecording.observe(connectionGeneration.load(), connected.load());
  setWifiStatus(wifiCurrentState);
  Serial.println(sent ? "Audio confirmed saved on paired terminal; no backend processing."
                      : "Audio upload not confirmed; retained in board RAM. Retry network to resend to the same BLE session.");
  busy.store(false);
  powerPolicy.noteActivity(millis());
}

void pollAudioUsb() {
  // Read-only local diagnostic/export commands: no remote command starts recording.
  static char command[80];
  static size_t used = 0;
  static bool overflow = false;
  for (unsigned budget=0; budget<80 && Serial.available(); ++budget) {
    const char ch = Serial.read();
    if (ch == '\r') continue;
    if (ch != '\n') {
      if (used < sizeof(command)-1 && !overflow) command[used++] = ch;
      else overflow = true;
      continue;
    }
    command[used] = 0;
    if (!overflow && !strcmp(command, "WG_SLEEP_STATUS")) {
      Serial.setTxTimeoutMs(100);
      printSleepStatus();
      Serial.setTxTimeoutMs(0);
    } else if (!overflow && !strcmp(command, "WG_BUTTON_STATUS")) {
      Serial.setTxTimeoutMs(100);
      Serial.printf("\nWG_BUTTON_STATUS firmware=%s ready=%d D0=%d D1=%d\n",
                    FIRMWARE_VERSION, systemReady, digitalRead(MEDIA_BUTTON_PIN), digitalRead(POWER_BUTTON_PIN));
      Serial.setTxTimeoutMs(0);
    } else if (!overflow && !strcmp(command, "WG_AUDIO_STATUS")) {
      Serial.setTxTimeoutMs(100);
      const auto gen = connectionGeneration.load();
      const auto mtu = canSend(gen) ? bleServer->getPeerMTU(connectionId.load()) : 0;
      bool streaming = false;
#if defined(CONFIG_NIMBLE_ENABLED)
      ble_gap_conn_desc desc = {};
      streaming = mtu >= VoiceStream::packetBytes+3 && voicePeer.load() == gen && meterPeer.load() == gen &&
                  !ble_gap_conn_find(connectionId.load(),&desc) && desc.sec_state.encrypted;
#endif
      Serial.printf("\nWG_AUDIO_STATUS {\"id\":%lu,\"bytes\":%u,\"rate\":16000,\"maxMs\":20000,\"micOff\":%s,\"reason\":\"%s\",\"delivery\":\"%s\",\"firmware\":\"%s\",\"mtu\":%u,\"streamReady\":%s,\"lastStreamAck\":%s}\n",
          (unsigned long)localRecorder.id(), (unsigned)localRecorder.size(), localRecorder.micOff() ? "true" : "false",
          localRecorder.reason(), pendingRecording.state(), FIRMWARE_VERSION, (unsigned)mtu,
          streaming ? "true" : "false", lastVoiceDelivered ? "true" : "false");
      Serial.setTxTimeoutMs(0);
    } else if (!overflow) {
      unsigned long id = 0, offset = 0;
      char extra = 0;
      if (sscanf(command, "WG_AUDIO_READ %lu %lu %c", &id, &offset, &extra) == 2) {
        Serial.setTxTimeoutMs(100);
        if (id != localRecorder.id() || !localRecorder.data() || offset >= localRecorder.size()) {
          Serial.println("\nWG_AUDIO_ERROR unavailable_or_changed");
        } else {
          const size_t count = min(static_cast<size_t>(512), localRecorder.size()-static_cast<size_t>(offset));
          const uint8_t* bytes = localRecorder.data()+offset;
          char hex[1025];
          const char* digits = "0123456789abcdef";
          for (size_t i=0; i<count; ++i) { hex[i*2] = digits[bytes[i]>>4]; hex[i*2+1] = digits[bytes[i]&15]; }
          hex[count*2] = 0;
          Serial.printf("\nWG_AUDIO_DATA %lu %lu %08lx %s\n", id, offset,
                        (unsigned long)ShortRecording::crc32(bytes, count), hex);
        }
        Serial.setTxTimeoutMs(0);
      }
    }
    used = 0; overflow = false;
    break;
  }
}

void enterDeepSleep(SleepMode mode) {
  // 松手以后才调用，避免刚睡下就被同一个低电平立即唤醒。
  if (buttonTaskHandle) vTaskSuspend(buttonTaskHandle);
  if (sleepRequested.load()) mode = SleepMode::Manual;
  if (mode == SleepMode::Automatic &&
      (captureRequested.load() || buttonActivity.load() || !allButtonsReleased.load())) {
    if (buttonTaskHandle) vTaskResume(buttonTaskHandle);
    return;
  }
  // 防止自动休眠决定后、暂停检测任务之前恰好有人按下按钮。
  if (digitalRead(POWER_BUTTON_PIN) == LOW ||
      (mode == SleepMode::Automatic && digitalRead(MEDIA_BUTTON_PIN) == LOW)) {
    if (buttonTaskHandle) vTaskResume(buttonTaskHandle);
    return;
  }
  Serial.println("Deep sleep: D1 released; preparing wake pin.");
  // 关闭蓝牙期间保持运行，避免自动轻睡与关闭驱动交错。
  bool sleepPowerHeld = activityPower.enabled() && activityPower.acquire() == ESP_OK;
  if (activityPower.enabled() && !sleepPowerHeld) {
    activityPower.release();
    if (buttonTaskHandle) vTaskResume(buttonTaskHandle);
    return;
  }
  const bool restoreIrq = irqButtons;
  if (restoreIrq) disarmButtonWake();
  gpio_num_t wakePin = static_cast<gpio_num_t>(POWER_BUTTON_PIN);
  esp_sleep_disable_wakeup_source(ESP_SLEEP_WAKEUP_ALL);
  esp_err_t error = rtc_gpio_init(wakePin);
  if (error == ESP_OK) error = rtc_gpio_set_direction(wakePin, RTC_GPIO_MODE_INPUT_ONLY);
  if (error == ESP_OK) error = rtc_gpio_pullup_en(wakePin);
  if (error == ESP_OK) error = rtc_gpio_pulldown_dis(wakePin);
  if (error == ESP_OK) error = esp_sleep_enable_ext0_wakeup(wakePin, 0);
  if (error != ESP_OK) {
    Serial.printf("Wake pin configuration failed: 0x%x; staying awake.\n", error);
    rtc_gpio_deinit(wakePin);
    pinMode(POWER_BUTTON_PIN, INPUT_PULLUP);
    if (restoreIrq) armButtonWake();
    if (sleepPowerHeld) activityPower.release();
    sleepRequested = false;
    if (buttonTaskHandle) vTaskResume(buttonTaskHandle);
    return;
  }
  captureRequested.store(false);
  Serial.println("Deep sleep: wake pin ready; stopping camera.");
  const bool cameraStopped = stopCamera() && !cameraFault;
  localRecorder.idlePins();
  WiFi.disconnect(true, false);
  WiFi.mode(WIFI_OFF);
  if (bluetoothReady) {
    Serial.println("Deep sleep: stopping BLE advertising.");
    BLEDevice::getAdvertising()->stop();
    if (connected.load()) {
      Serial.println("Deep sleep: disconnecting BLE peer.");
      bleServer->disconnect(connectionId.load());
      uint32_t disconnectStarted = millis();
      while (connected.load() && millis() - disconnectStarted < 500) delay(10);
    }
#if defined(CONFIG_NIMBLE_ENABLED)
    // 深睡后会重启，不必删除Arduino的GATT对象。先停host，避免先删对象后
    // 仍有蓝牙回调访问它们；直接按ESP-IDF顺序关闭host/controller。
    Serial.println("Deep sleep: stopping NimBLE host.");
    int hostError = nimble_port_stop();
    Serial.printf("Deep sleep: NimBLE host stop result=%d.\n", hostError);
    if (hostError != 0) {
      Serial.println("Deep sleep failed: BLE host did not stop; reset the board.");
      rtc_gpio_deinit(wakePin);
      pinMode(POWER_BUTTON_PIN, INPUT_PULLUP);
      esp_sleep_disable_wakeup_source(ESP_SLEEP_WAKEUP_EXT0);
      if (restoreIrq) armButtonWake();
      if (sleepPowerHeld) activityPower.release();
      sleepRequested = false;
      if (buttonTaskHandle) vTaskResume(buttonTaskHandle);
      return;
    }
    Serial.println("Deep sleep: deinitializing NimBLE and controller.");
    esp_err_t radioError = nimble_port_deinit();
    Serial.printf("Deep sleep: NimBLE deinit result=%s.\n", esp_err_to_name(radioError));
#else
    Serial.println("Deep sleep: deinitializing BLE.");
    BLEDevice::deinit(false);
#endif
    bluetoothReady = false;
  }
  connected.store(false);
  subscribed.store(false);
  restartAdvertising.store(false);
  digitalWrite(LED_BUILTIN, HIGH);
  // All paths that can cancel sleep must return before the pads are locked.
  const uint64_t holdErrors = SensePins::park(true);
  previousIdleMs = lightSleepMs.load();
  previousIdleCount = lightSleeps.load();
  sleepSession.begin(mode, time(nullptr), holdErrors, cameraStopped);
  Serial.printf("Sense sleep: camera_stop=%d hold_errors=0x%llx supply=shared_3V3\n",
                cameraStopped, (unsigned long long)holdErrors);
  if (mode == SleepMode::Automatic) {
    Serial.println("Auto sleeping. Short press D1 to wake.");
  } else {
    Serial.println("Manual sleeping. Tap D1 to wake.");
  }
  Serial.println("Deep sleep: entering esp_deep_sleep_start now.");
  Serial.flush();
  WakeTiming::arm();
  esp_deep_sleep_start();
}

void loop() {
  linkPower.observe(connectionGeneration.load(), millis());
  if (!busy.load() && !sleepRequested.load()) pollAudioUsb();
  if (!busy.load() && wifiSessionLost.exchange(false)) {
    pendingRecording.observe(connectionGeneration.load(), false);
    wifiPhotos.configure(WifiPhotoConfig{});
    setWifiStatus("disabled");
  }
  if (!busy.load() && !recordingRequested.load() && wifiConfigPending.load() && !sleepRequested.load()) {
    WifiPhotoConfig config;
    uint32_t generation;
    portENTER_CRITICAL(&wifiConfigMux);
    config = pendingWifiConfig;
    generation = pendingWifiGeneration;
    pendingWifiConfig = WifiPhotoConfig{};
    wifiConfigPending.store(false);
    portEXIT_CRITICAL(&wifiConfigMux);
    if (connected.load() && generation == connectionGeneration.load()) {
      wifiPhotos.configure(config, generation);
      setWifiStatus(!config.enabled ? "disabled" : wifiPhotos.probeDeferred() ? "no_2g_ap" : "configured");
    }
  }
  // No busy flag for a background probe. The button task must be allowed
  // to cancel it, even just after waking while the Mac is reconnecting.
  const auto probePeer = connectionGeneration.load();
  if (connected.load() && systemReady && !cameraFault && cameraState != CameraState::Active &&
      !busy.load() && !sleepRequested.load() && !captureRequested.load() && !recordingRequested.load() &&
      allButtonsReleased.load() && wifiPhotos.probeDue(probePeer) && beginActivePower(false)) {
    const bool reachable = wifiPhotos.send(nullptr, 0, "", [probePeer]() {
      return sleepRequested.load() || captureRequested.load() || recordingRequested.load() ||
             !connected.load() || connectionGeneration.load() != probePeer;
    }, setWifiStatus);
    endActivePower();
    if (reachable) pendingRecording.retry(connectionGeneration.load(), connected.load());
    linkPower.busy(millis());
  }
  static uint32_t faultHeartbeatAt = 0;
  if (cameraFault && millis() - faultHeartbeatAt >= 5000) {
    faultHeartbeatAt = millis();
    Serial.printf("Camera fault heartbeat: firmware=%s uptime=%lu ms reset=%d; capture disabled. Sensor power is still connected.\n",
                  FIRMWARE_VERSION, (unsigned long)millis(), (int)esp_reset_reason());
  }
  if (buttonActivity.exchange(false)) powerPolicy.noteActivity(millis());
  static bool sleepNoticeShown = false;
  if (sleepRequested.load() && !sleepNoticeShown) {
    Serial.println("Sleep requested. Cancelling photo; release D1 to enter deep sleep.");
    sleepNoticeShown = true;
  }
  if (sleepRequested && !busy.load()) {
    powerPolicy.cancelPhoto(); // 手动长按优先，取消尚未开始的拍照请求。
    digitalWrite(LED_BUILTIN, LOW); // 长按确认后亮灯，松手即休眠。
    if (powerButtonReleased.load() && digitalRead(POWER_BUTTON_PIN) == HIGH) {
      enterDeepSleep(SleepMode::Manual);
    }
  } else {
    sleepNoticeShown = false;
    if (bluetoothReady && restartAdvertising.exchange(false)) {
      if (!connected.load()) BLEDevice::startAdvertising();
    }
    if (recordingRequested.exchange(false)) recordLocalQuestion();
    if (captureRequested.exchange(false)) {
      if (systemReady) {
        if (powerPolicy.requestPhoto(millis())) {
          Serial.println("Photo queued; capturing now, then waiting up to 30s for BLE if needed.");
        }
      } else {
        Serial.println("Camera unavailable; reset the board after checking the camera.");
        powerPolicy.photoFinished(millis());
      }
    }
    if (powerPolicy.hasPendingPhoto() && !sleepRequested.load()) {
      // 等到电脑真的订阅后才消费请求；连接回调不会清掉PowerPolicy中的请求。
      if (powerPolicy.connectionTimedOut(millis())) {
        Serial.println("BLE connection/subscription timed out; photo cancelled. Short press to retry.");
        powerPolicy.photoFinished(millis());
      } else if (bluetoothReady) {
        takeAndSendPhoto(); // 先取帧并保存到PSRAM，不等重连后再拍摄。
      }
    }
    if (!captureRequested.load() && !recordingRequested.load() && !powerPolicy.hasPendingPhoto()) sendPendingRecording();
    if (!sleepRequested.load() && !busy.load() && allButtonsReleased.load() &&
        !captureRequested.load() && !buttonActivity.load() &&
        powerPolicy.shouldAutoSleep(millis(), KEEP_BLE_CONNECTED)) {
      enterDeepSleep(SleepMode::Automatic);
      powerPolicy.noteActivity(millis()); // 若未进入睡眠，避免配置失败时每10ms重试。
    }
  }
#if defined(CONFIG_NIMBLE_ENABLED)
  if (bluetoothReady && connected.load() && subscribed.load() && !sleepRequested.load() &&
      !busy.load() && !captureRequested.load() && !recordingRequested.load() &&
      linkPower.requestIdle(millis())) {
    // 45-60 ms, peripheral latency 1. The central negotiates the final values.
    bleServer->updateConnParams(connectionId.load(), 36, 48, 1, 400);
  }
#endif
  // Never poll an idle device at 100 Hz. Button actions wake this wait immediately.
  if (loopEvent) xSemaphoreTake(loopEvent, pdMS_TO_TICKS(100));
  else delay(10);
}
