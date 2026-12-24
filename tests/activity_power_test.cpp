#include "../hardware/sketch_oct12a/activity_power.h"
#include <cassert>
#include <cstdio>

struct esp_pm_lock { esp_pm_lock_type_t type; int held = 0; bool live = true; };
static esp_pm_lock locks[4];
static int created, deleted;
static esp_pm_lock_type_t acquired[8];
static int acquisitionCount;
static int failCreateAt = -1, failAcquireAt = -1;
static bool failConfiguration, failCpuRelease;
static esp_pm_config_t configured;

static void resetMock() {
  created = deleted = acquisitionCount = 0;
  failCreateAt = failAcquireAt = -1;
  failConfiguration = failCpuRelease = false;
}

esp_err_t esp_pm_lock_create(esp_pm_lock_type_t type, int, const char*, esp_pm_lock_handle_t* out) {
  if (created == failCreateAt) return ESP_ERR_NO_MEM;
  locks[created] = {type, 0, true};
  *out = &locks[created++];
  return ESP_OK;
}
esp_err_t esp_pm_configure(const void* config) {
  configured = *static_cast<const esp_pm_config_t*>(config);
  return failConfiguration ? ESP_ERR_NOT_SUPPORTED : ESP_OK;
}
esp_err_t esp_pm_lock_acquire(esp_pm_lock_handle_t lock) {
  assert(lock && lock->live);
  int call = acquisitionCount++;
  acquired[call] = lock->type;
  if (call == failAcquireAt) return ESP_ERR_INVALID_STATE;
  ++lock->held;
  return ESP_OK;
}
esp_err_t esp_pm_lock_release(esp_pm_lock_handle_t lock) {
  assert(lock && lock->live && lock->held > 0);
  if (failCpuRelease && lock->type == ESP_PM_CPU_FREQ_MAX) return ESP_ERR_INVALID_STATE;
  --lock->held;
  return ESP_OK;
}
esp_err_t esp_pm_lock_delete(esp_pm_lock_handle_t lock) {
  assert(lock && lock->live && lock->held == 0);
  lock->live = false;
  ++deleted;
  return ESP_OK;
}

int main() {
  resetMock();
  {
    ActivityPower power;
    assert(power.begin(true) == ESP_OK && power.enabled());
    assert(configured.light_sleep_enable && configured.min_freq_mhz == 80 && configured.max_freq_mhz == 240);
    assert(power.acquire() == ESP_OK);
    assert(acquired[0] == ESP_PM_NO_LIGHT_SLEEP && acquired[1] == ESP_PM_CPU_FREQ_MAX);
    assert(power.acquire() == ESP_ERR_INVALID_STATE); // 禁止重复获取导致永不释放。
    assert(power.release() == ESP_OK);
    assert(locks[0].held == 0 && locks[1].held == 0);
    assert(power.release() == ESP_OK); // 清理可重复调用，不能多释放一次。
    assert(power.acquire(false) == ESP_OK);
    assert(locks[0].held == 1 && locks[1].held == 0);
    assert(power.release() == ESP_OK && locks[0].held == 0);
    assert(power.acquire() == ESP_OK && power.release() == ESP_OK); // 下一张可重用。
  }
  resetMock();
  {
    ActivityPower power;
    failCreateAt = 0;
    assert(power.begin(true) == ESP_ERR_NO_MEM && !power.enabled());
    assert(created == 0 && deleted == 0);
    assert(power.acquire() == ESP_ERR_NOT_SUPPORTED);
  }
  resetMock();
  {
    ActivityPower power;
    failCreateAt = 1;
    assert(power.begin(true) == ESP_ERR_NO_MEM && !power.enabled());
    assert(created == 1 && deleted == 1);
  }
  resetMock();
  {
    ActivityPower power;
    failConfiguration = true;
    assert(power.begin(true) == ESP_ERR_NOT_SUPPORTED && !power.enabled());
    assert(created == 2 && deleted == 2); // 不支持PM的标准SDK应完整回退。
  }
  resetMock();
  {
    ActivityPower power;
    assert(power.begin(false) == ESP_OK && !configured.light_sleep_enable);
    failAcquireAt = 1;
    assert(power.acquire() == ESP_ERR_INVALID_STATE);
    assert(locks[0].held == 0 && locks[1].held == 0); // 第二把失败必须归还第一把。
    failAcquireAt = -1;
    assert(power.acquire() == ESP_OK && power.release() == ESP_OK);
  }
  resetMock();
  {
    ActivityPower power;
    assert(power.begin(true) == ESP_OK && power.acquire() == ESP_OK);
    failCpuRelease = true;
    assert(power.release() == ESP_ERR_INVALID_STATE);
    assert(locks[0].held == 0 && locks[1].held == 1);
    failCpuRelease = false;
    assert(power.release() == ESP_OK && locks[1].held == 0);
  }
  std::puts("Activity power tests passed.");
}
