#pragma once
#include <atomic>
#include "driver/i2s_pdm.h"
#include "esp_heap_caps.h"
#include "esp_pm.h"
#include "sense_sleep.h"
#include "short_recording.h"

// Main-loop owned. The indicator may consume the captured PCM prefix synchronously.
class LocalRecorder {
 public:
  void idlePins() {
    esp_rom_gpio_connect_out_signal(SensePins::micClk, SIG_GPIO_OUT_IDX, false, false);
    pinMode(SensePins::micClk, OUTPUT); digitalWrite(SensePins::micClk, LOW);
    pinMode(SensePins::micData, INPUT);
  }
  bool fault() const { return fault_; }
  bool micOff() const { return !enabled_ && !rx_; }
  uint32_t id() const { return id_; }
  size_t size() const { return size_; }
  const uint8_t* data() const { return wav_; }
  const char* reason() const { return reason_; }

  template <typename Stop, typename Cancel, typename Indicator>
  bool record(Stop stop, Cancel cancel, Indicator indicator) {
    if (fault_) { reason_ = "microphone_fault"; return false; }
    auto* next = static_cast<uint8_t*>(heap_caps_malloc(ShortRecording::maxWavBytes,
                                                       MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!next) { reason_ = "no_memory"; return false; }
    reason_ = "error";
    overflow_.store(false);
    esp_err_t error = ESP_OK;
#if CONFIG_PM_ENABLE
    error = esp_pm_lock_create(ESP_PM_NO_LIGHT_SLEEP, 0, "worktablet_mic", &awake_);
    if (error == ESP_OK) error = esp_pm_lock_acquire(awake_);
    awakeHeld_ = error == ESP_OK;
#endif
    // CPU remains at idle speed. Only I2S and its DMA run while recording.
    i2s_chan_config_t channel = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
    channel.dma_desc_num = 6;
    channel.dma_frame_num = 256;
    if (error == ESP_OK) error = i2s_new_channel(&channel, nullptr, &rx_);
    i2s_pdm_rx_config_t config = {};
    config.clk_cfg = I2S_PDM_RX_CLK_DEFAULT_CONFIG(ShortRecording::sampleRate);
    config.slot_cfg = I2S_PDM_RX_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO);
    config.gpio_cfg.clk = SensePins::micClk;
    config.gpio_cfg.din = SensePins::micData;
    if (error == ESP_OK) error = i2s_channel_init_pdm_rx_mode(rx_, &config);
    i2s_event_callbacks_t callbacks = {};
    callbacks.on_recv_q_ovf = onOverflow;
    if (error == ESP_OK) error = i2s_channel_register_event_callback(rx_, &callbacks, this);
    if (error == ESP_OK) error = i2s_channel_enable(rx_);
    enabled_ = error == ESP_OK;
    size_t pcmBytes = 0;
    if (enabled_) {
      // Discard startup settling samples, keeping the receiver queue drained.
      uint8_t warmup[512];
      for (unsigned i=0; i<8 && error == ESP_OK && !stop() && !cancel(); ++i) {
        size_t read = 0;
        error = i2s_channel_read(rx_, warmup, sizeof(warmup), &read, 50);
        if (read != sizeof(warmup)) error = ESP_FAIL;
      }
      const uint32_t started = millis();
      indicator(0, nullptr, 0);
      while (error == ESP_OK && !stop() && !cancel() && !overflow_.load() &&
             !ShortRecording::atLimit(started, millis(), pcmBytes)) {
        size_t read = 0;
        const size_t count = ShortRecording::nextRead(pcmBytes, 512);
        error = i2s_channel_read(rx_, next + ShortRecording::headerBytes + pcmBytes, count, &read, 50);
        if (read > count || read % 2 || !read) error = ESP_FAIL;
        if (error == ESP_OK) pcmBytes += read;
        indicator(millis() - started, next + ShortRecording::headerBytes, pcmBytes);
      }
      if (cancel()) reason_ = "cancelled";
      else if (overflow_.load()) reason_ = "overrun";
      else if (error != ESP_OK) reason_ = "read_error";
      else reason_ = stop() ? "button" : "limit";
    } else {
      reason_ = "init_error";
    }
    const bool complete = error == ESP_OK && !overflow_.load() && !cancel() && pcmBytes > 0;
    const bool stopped = shutdown();
    if (complete && stopped && ShortRecording::wavHeader(next, pcmBytes)) {
      // A failed new recording leaves the last complete one available.
      heap_caps_free(wav_); wav_ = next; size_ = ShortRecording::headerBytes + pcmBytes;
      const uint32_t previousId = id_;
      do { id_ = esp_random(); } while (!id_ || id_ == previousId);
      return true;
    }
    heap_caps_free(next);
    if (!stopped) reason_ = "shutdown_error";
    Serial.printf("Audio recording failed: %s; i2s=%s; mic_off=%d\n", reason_, esp_err_to_name(error), micOff());
    return false;
  }

 private:
  // This SDK enables CONFIG_I2S_ISR_IRAM_SAFE; both callback and state must
  // remain accessible while flash cache is disabled.
  static bool IRAM_ATTR onOverflow(i2s_chan_handle_t, i2s_event_data_t*, void* context) {
    static_cast<LocalRecorder*>(context)->overflow_.store(true);
    return false;
  }
  bool shutdown() {
    bool ok = true;
    if (rx_ && enabled_) {
      if (i2s_channel_disable(rx_) == ESP_OK) enabled_ = false;
      else ok = false;
    }
    if (rx_ && !enabled_) {
      if (i2s_del_channel(rx_) == ESP_OK) rx_ = nullptr;
      else ok = false;
    }
    idlePins(); // Stop the physical PDM clock even if driver cleanup fails.
#if CONFIG_PM_ENABLE
    if (awakeHeld_) {
      if (esp_pm_lock_release(awake_) == ESP_OK) awakeHeld_ = false;
      else ok = false;
    }
    if (awake_ && !awakeHeld_) {
      if (esp_pm_lock_delete(awake_) == ESP_OK) awake_ = nullptr;
      else ok = false;
    }
#endif
    if (!ok) fault_ = true;
    return ok;
  }
  i2s_chan_handle_t rx_ = nullptr;
  bool enabled_ = false, fault_ = false;
  std::atomic<bool> overflow_{false};
  uint8_t* wav_ = nullptr;
  size_t size_ = 0;
  uint32_t id_ = 0;
  const char* reason_ = "empty";
#if CONFIG_PM_ENABLE
  esp_pm_lock_handle_t awake_ = nullptr;
  bool awakeHeld_ = false;
#endif
};
