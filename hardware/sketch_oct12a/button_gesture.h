#pragma once
#include <stdint.h>

constexpr uint32_t D0_RECORD_HOLD_MS = 500;
constexpr uint32_t D1_POWER_HOLD_MS = 2000;

enum class ButtonEvent { None, ShortPress, LongPress };

// 低电平按下由调用者转换成 pressed；消抖后，短按只在松手时触发。
class ButtonGesture {
 public:
  ButtonGesture(uint32_t debounceMs, uint32_t longPressMs)
      : debounceMs_(debounceMs), longPressMs_(longPressMs) {}

  void reset(bool pressed, uint32_t now) {
    rawPressed_ = stablePressed_ = pressed;
    changedAt_ = pressedAt_ = now;
    longReported_ = false;
  }

  ButtonEvent update(bool pressed, uint32_t now) {
    if (pressed != rawPressed_) {
      rawPressed_ = pressed;
      changedAt_ = now;
    }
    if (rawPressed_ != stablePressed_ && now - changedAt_ >= debounceMs_) {
      stablePressed_ = rawPressed_;
      if (stablePressed_) {
        pressedAt_ = changedAt_;
        longReported_ = false;
      } else if (!longReported_) {
        // 即使拍照期间采样间隔较长，也不能把已长按的松手当成短按。
        return changedAt_ - pressedAt_ >= longPressMs_
                   ? ButtonEvent::LongPress : ButtonEvent::ShortPress;
      }
    }
    if (stablePressed_ && rawPressed_ && !longReported_ &&
        now - pressedAt_ >= longPressMs_) {
      longReported_ = true;
      return ButtonEvent::LongPress;
    }
    return ButtonEvent::None;
  }

  bool isPressed() const { return stablePressed_; }
  bool isLongPressHeld() const { return stablePressed_ && longReported_; }

 private:
  uint32_t debounceMs_, longPressMs_;
  uint32_t changedAt_ = 0, pressedAt_ = 0;
  bool rawPressed_ = false, stablePressed_ = false, longReported_ = false;
};

enum class ButtonAction { None, Photo, Record, Sleep };

// Called only by the button task. D1 has priority over a simultaneous D0 press.
class GlassButtons {
 public:
  explicit GlassButtons(uint32_t debounceMs)
      : media_(debounceMs, D0_RECORD_HOLD_MS), power_(debounceMs, D1_POWER_HOLD_MS) {}

  void reset(bool mediaDown, bool powerDown, uint32_t now) {
    media_.reset(mediaDown, now);
    power_.reset(powerDown, now);
    ignoreMedia_ = mediaDown;
    ignorePower_ = powerDown;
  }

  ButtonAction update(bool mediaDown, bool powerDown, bool canStart, uint32_t now) {
    const auto media = media_.update(mediaDown, now);
    const auto power = power_.update(powerDown, now);
    const bool powerUp = !powerDown && !power_.isPressed();
    const bool mediaUp = !mediaDown && !media_.isPressed();
    // Block a press begun during capture, even if released after capture ends.
    if ((!canStart || !powerUp) && (!mediaUp || media != ButtonEvent::None)) ignoreMedia_ = true;
    ButtonAction action = ButtonAction::None;
    if (power == ButtonEvent::LongPress && !ignorePower_) {
      action = ButtonAction::Sleep;
    } else if (canStart && !ignoreMedia_ && powerUp) {
      if (media == ButtonEvent::ShortPress) action = ButtonAction::Photo;
      if (media == ButtonEvent::LongPress && media_.isLongPressHeld()) action = ButtonAction::Record;
    }
    if (mediaUp) ignoreMedia_ = false;
    if (powerUp) ignorePower_ = false;
    return action;
  }

  bool recordingHeld() const { return media_.isLongPressHeld(); }
  bool powerPressed() const { return power_.isPressed(); }
  bool mediaPressed() const { return media_.isPressed(); }

 private:
  ButtonGesture media_, power_;
  bool ignoreMedia_ = false, ignorePower_ = false;
};
