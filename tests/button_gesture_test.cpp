#include "../hardware/sketch_oct12a/button_gesture.h"
#include <cassert>
#include <cstdio>

int main() {
  GlassButtons keys(35);
  keys.reset(false, false, 0);
  auto press = [&](uint32_t ms, bool d0, bool d1, bool ready = true) {
    return keys.update(d0, d1, ready, ms);
  };
  using A = ButtonAction;
  // Automatic light sleep suspends sampling until the first low-level IRQ.
  // That very press must count, with no reset or separate D1 wake gesture.
  assert(press(60000,true,false) == A::None);
  assert(press(60040,true,false) == A::None);
  assert(press(60100,false,false) == A::None);
  assert(press(60140,false,false) == A::Photo);
  assert(press(120000,true,false) == A::None);
  assert(press(120040,true,false) == A::None);
  assert(press(120490,true,false) == A::None);
  assert(press(120500,true,false) == A::Record && keys.recordingHeld());
  assert(press(123000,true,false,false) == A::None && keys.recordingHeld());
  assert(press(123100,false,false,false) == A::None);
  assert(press(123140,false,false) == A::None && !keys.recordingHeld());
  assert(press(180000,false,true) == A::None);
  assert(press(180040,false,true) == A::None);
  assert(press(180500,false,true) == A::None);
  assert(press(182000,false,true) == A::Sleep);

  keys.reset(false, false, 0);
  assert(press(10,true,false) == A::None);
  assert(press(45,true,false) == A::None);
  assert(press(509,false,false) == A::None);
  assert(press(544,false,false) == A::Photo);
  press(600,true,false);
  press(635,true,false);
  assert(press(1100,true,false) == A::Record && keys.recordingHeld());
  assert(press(1200,false,false,false) == A::None && keys.recordingHeld());
  assert(press(1235,false,false,false) == A::None && !keys.recordingHeld());

  press(1300,false,true);
  press(1335,false,true);
  press(1450,false,false);
  assert(press(1485,false,false) == A::None); // D1 tap never takes a photo.
  press(1500,true,true);
  press(1535,true,true);
  assert(press(2000,true,true) == A::None);
  assert(press(3499,true,true) == A::None);
  assert(press(3500,true,true) == A::Sleep);
  press(3600,false,false);
  assert(press(3635,false,false) == A::None);
  assert(!keys.mediaPressed() && !keys.powerPressed());

  keys.reset(true,false,0); // D0 already held on startup.
  assert(press(500,true,false) == A::None);
  press(650,false,false);
  assert(press(685,false,false) == A::None);
  press(700,true,false,false);
  press(735,true,false,false);
  press(800,false,false);
  assert(press(835,false,false) == A::None); // Busy press cannot fire later.
  press(1000,false,true,false);
  press(1035,false,true,false);
  assert(press(3000,false,true,false) == A::Sleep); // D1 remains available.

  ButtonGesture button(35, D1_POWER_HOLD_MS);
  button.reset(false, 0);
  assert(button.update(true, 100) == ButtonEvent::None);
  assert(button.update(false, 110) == ButtonEvent::None); // 接触抖动不是拍照。
  assert(button.update(false, 150) == ButtonEvent::None);
  assert(button.update(true, 200) == ButtonEvent::None);
  assert(button.update(true, 235) == ButtonEvent::None); // 按下不立即拍，等待区分长按。
  assert(button.update(false, 500) == ButtonEvent::None);
  assert(button.update(false, 535) == ButtonEvent::ShortPress);
  assert(button.update(false, 600) == ButtonEvent::None);

  button.update(true, 1000);
  button.update(true, 1035);
  assert(button.update(true, 2999) == ButtonEvent::None);
  assert(button.update(true, 3000) == ButtonEvent::LongPress);
  assert(button.update(true, 5000) == ButtonEvent::None); // 按住只报一次。
  button.update(false, 5100);
  assert(button.update(false, 5135) == ButtonEvent::None); // 长按松手不补拍。

  button.reset(false, 0);
  button.update(true, 100);
  button.update(true, 135);
  button.update(false, 2099);
  assert(button.update(false, 2134) == ButtonEvent::ShortPress); // 松手消抖不延长按住时间。

  button.reset(false, 0);
  button.update(true, 100);
  button.update(true, 135);
  button.update(false, 2600); // 模拟获取相机帧导致较长采样间隔。
  assert(button.update(false, 2635) == ButtonEvent::LongPress);
  assert(button.update(false, 2700) == ButtonEvent::None);

  button.reset(false, 0);
  button.update(true, 100);
  button.update(true, 135);
  button.update(false, 500);
  button.update(true, 510); // 松手抖动不能产生第二次按压。
  assert(button.update(true, 545) == ButtonEvent::None);
  button.update(false, 800);
  assert(button.update(false, 835) == ButtonEvent::ShortPress);

  // The same D1 that triggered EXT0 cannot put the device back to sleep.
  keys.reset(false, true, 0);
  assert(press(2500,false,true) == A::None);
  assert(press(2600,false,false) == A::None);
  assert(press(2640,false,false) == A::None);
  press(2700,false,true);
  press(2740,false,true);
  assert(press(4700,false,true) == A::Sleep);
  keys.reset(false, false, 0); // wake tap ended during boot
  press(3,true,false);
  press(40,true,false);
  press(88,false,false);
  assert(press(125,false,false) == A::Photo);
  button.reset(true, 0);
  assert(button.update(true, 2000) == ButtonEvent::LongPress);
  button.update(false, 2100);
  assert(button.update(false, 2135) == ButtonEvent::None);
  assert(!button.isPressed());
  button.reset(true, 0);
  button.update(false, 300);
  assert(button.update(false, 335) == ButtonEvent::ShortPress);
  assert(!button.isPressed());

  const uint32_t nearWrap = UINT32_MAX - 100;
  button.reset(false, nearWrap);
  button.update(true, nearWrap + 10);
  button.update(true, nearWrap + 45);
  assert(button.update(true, nearWrap + 2010) == ButtonEvent::LongPress);
  button.update(false, nearWrap + 2100);
  assert(button.update(false, nearWrap + 2135) == ButtonEvent::None);
  std::puts("Button gesture tests passed.");
}
