#pragma once

using esp_err_t = int;
constexpr esp_err_t ESP_OK = 0;
constexpr esp_err_t ESP_ERR_NOT_SUPPORTED = 1;
constexpr esp_err_t ESP_ERR_INVALID_STATE = 2;
constexpr esp_err_t ESP_ERR_NO_MEM = 3;
enum esp_pm_lock_type_t { ESP_PM_CPU_FREQ_MAX, ESP_PM_APB_FREQ_MAX, ESP_PM_NO_LIGHT_SLEEP };
struct esp_pm_config_t { int max_freq_mhz, min_freq_mhz; bool light_sleep_enable; };
struct esp_pm_lock;
using esp_pm_lock_handle_t = esp_pm_lock*;
esp_err_t esp_pm_lock_create(esp_pm_lock_type_t, int, const char*, esp_pm_lock_handle_t*);
esp_err_t esp_pm_configure(const void*);
esp_err_t esp_pm_lock_acquire(esp_pm_lock_handle_t);
esp_err_t esp_pm_lock_release(esp_pm_lock_handle_t);
esp_err_t esp_pm_lock_delete(esp_pm_lock_handle_t);
