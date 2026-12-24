#pragma once
#include <stdint.h>

enum class SleepMode : uint8_t { Manual, Automatic };
// RTC memory only. Any D1 wake now ends the session, even a short tap.
struct SleepSession {
  SleepMode mode;
  int64_t startedAt;
  uint64_t holdErrors;
  bool cameraStopped;

  void begin(SleepMode next, int64_t now, uint64_t errors, bool stopped) {
    startedAt = now;
    holdErrors = errors;
    cameraStopped = stopped;
    mode = next;
  }

  int64_t elapsed(int64_t now) const {
    return startedAt < 0 || now < startedAt ? -1 : now - startedAt;
  }
};

// Only request slow intervals on a settled link. Bursts of photos/audio
// keep the fast link until the idle deadline; no update from a BLE callback.
class LinkPower {
 public:
  void observe(uint32_t generation, uint32_t now) {
    if (generation_ == generation) return;
    generation_ = generation;
    lastBusy_ = lastChange_ = now;
    slow_ = fastRequested_ = false;
  }
  void busy(uint32_t now) { lastBusy_ = now; }
  bool requestFast(uint32_t now) {
    busy(now);
    if (fastRequested_ || now - lastChange_ < 1500) return false;
    slow_ = false;
    fastRequested_ = true;
    lastChange_ = now;
    return true;
  }
  bool requestIdle(uint32_t now) {
    if (slow_ || now - lastBusy_ < 5000 || now - lastChange_ < 5000) return false;
    lastChange_ = now;
    fastRequested_ = false;
    slow_ = true;
    return true;
  }
 private:
  uint32_t generation_ = 0, lastBusy_ = 0, lastChange_ = 0;
  bool slow_ = false, fastRequested_ = false;
};

// 只在 Arduino loop/setup 中使用；GPIO/BLE 回调只发送原子请求。
class PowerPolicy {
 public:
  PowerPolicy(uint32_t idleMs, uint32_t connectionTimeoutMs)
      : idleMs_(idleMs), connectionTimeoutMs_(connectionTimeoutMs) {}

  bool requestPhoto(uint32_t now) {
    if (pendingPhoto_) return false; // 重复短按不延长连接截止时间，也不重复拍照。
    pendingPhoto_ = true;
    pendingSince_ = now;
    return true;
  }

  void photoFinished(uint32_t now) {
    pendingPhoto_ = false;
    idleArmed_ = true;
    idleSince_ = now; // 拍摄/发送结束之后才开始十秒计时，失败/超时也会返回省电。
  }

  void cancelPhoto() { pendingPhoto_ = false; }
  void noteActivity(uint32_t now) { if (idleArmed_) idleSince_ = now; }
  bool hasPendingPhoto() const { return pendingPhoto_; }
  bool connectionTimedOut(uint32_t now) const {
    return pendingPhoto_ && now - pendingSince_ >= connectionTimeoutMs_;
  }
  bool shouldAutoSleep(uint32_t now, bool keepConnected = false) const {
    return !keepConnected && idleArmed_ && !pendingPhoto_ && now - idleSince_ >= idleMs_;
  }

 private:
  uint32_t idleMs_, connectionTimeoutMs_;
  uint32_t pendingSince_ = 0, idleSince_ = 0;
  bool pendingPhoto_ = false, idleArmed_ = false;
};
