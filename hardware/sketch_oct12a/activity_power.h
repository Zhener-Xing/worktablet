#pragma once
#include "esp_pm.h"

// 主循环独占这些锁；相机初始化、取帧和BLE发送期间不能进入自动轻度休眠。
class ActivityPower {
 public:
  esp_err_t begin(bool lightSleep) {
    esp_err_t error = esp_pm_lock_create(ESP_PM_NO_LIGHT_SLEEP, 0, "worktablet_awake", &awakeLock_);
    if (error != ESP_OK) return error;
    error = esp_pm_lock_create(ESP_PM_CPU_FREQ_MAX, 0, "worktablet_camera", &cpuLock_);
    if (error == ESP_OK) {
      esp_pm_config_t config = {};
      config.max_freq_mhz = 240;
      config.min_freq_mhz = 80;
      config.light_sleep_enable = lightSleep;
      error = esp_pm_configure(&config);
    }
    if (error != ESP_OK) {
      if (cpuLock_) esp_pm_lock_delete(cpuLock_);
      esp_pm_lock_delete(awakeLock_);
      cpuLock_ = awakeLock_ = nullptr;
      return error;
    }
    enabled_ = true;
    return ESP_OK;
  }

  bool enabled() const { return enabled_; }

  esp_err_t acquire(bool boost = true) {
    if (!enabled_) return ESP_ERR_NOT_SUPPORTED;
    if (awakeHeld_ || cpuHeld_) return ESP_ERR_INVALID_STATE;
    esp_err_t error = esp_pm_lock_acquire(awakeLock_);
    if (error != ESP_OK) return error;
    awakeHeld_ = true;
    if (!boost) return ESP_OK;  // BLE/TLS waits need wakefulness, not a constant 240 MHz.
    error = esp_pm_lock_acquire(cpuLock_);
    if (error != ESP_OK) {
      if (esp_pm_lock_release(awakeLock_) == ESP_OK) awakeHeld_ = false;
      return error;
    }
    cpuHeld_ = true;
    return ESP_OK;
  }

  esp_err_t release() {
    esp_err_t error = ESP_OK;
    if (cpuHeld_) {
      error = esp_pm_lock_release(cpuLock_);
      if (error == ESP_OK) cpuHeld_ = false;
    }
    if (awakeHeld_) {
      esp_err_t awakeError = esp_pm_lock_release(awakeLock_);
      if (awakeError == ESP_OK) awakeHeld_ = false;
      if (error == ESP_OK) error = awakeError;
    }
    return error;
  }

 private:
  esp_pm_lock_handle_t awakeLock_ = nullptr, cpuLock_ = nullptr;
  bool enabled_ = false, awakeHeld_ = false, cpuHeld_ = false;
};
