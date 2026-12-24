#include "../hardware/sketch_oct12a/power_policy.h"
#include <cassert>
#include <cstdio>

int main() {
  LinkPower link;
  link.observe(1, 100);
  assert(!link.requestFast(400));  // do not race initial connection negotiation
  assert(link.requestFast(2000));
  assert(!link.requestFast(2500));
  link.busy(5000);
  assert(!link.requestIdle(9999) && link.requestIdle(10000));
  assert(!link.requestIdle(20000));
  assert(link.requestFast(25000));
  link.observe(2, 30000);
  assert(!link.requestIdle(30000) && link.requestIdle(35000));
  link.observe(3, UINT32_MAX - 100);
  assert(link.requestIdle(5000));

  SleepSession session{};
  session.begin(SleepMode::Manual, 100, 0, true);
  assert(session.elapsed(101) == 1);
  assert(session.cameraStopped && session.holdErrors == 0);
  session.begin(SleepMode::Manual, 250, 1ULL << 42, false);
  assert(session.elapsed(29050) == 28800);
  assert(!session.cameraStopped && session.holdErrors == (1ULL << 42));
  assert(session.elapsed(99) == -1);  // RTC time went backwards.
  session.begin(SleepMode::Automatic, 30000, 0, true);
  assert(session.mode == SleepMode::Automatic && session.elapsed(30001) == 1);
  assert(session.holdErrors == 0 && session.cameraStopped);

  PowerPolicy policy(10000, 30000);
  assert(!policy.shouldAutoSleep(60000)); // 冷启动先留出调试时间，拍照后才启用自动休眠。
  assert(policy.requestPhoto(60000));
  assert(!policy.shouldAutoSleep(70000)); // 等待连接时不能被十秒空闲计时切断。
  policy.noteActivity(71000);
  assert(policy.hasPendingPhoto()); // 连接/订阅期间的活动不能丢掉一次拍照请求。
  assert(!policy.requestPhoto(80000)); // 重复按键不排队，不延长30秒截止时间。
  assert(!policy.connectionTimedOut(89999));
  assert(policy.connectionTimedOut(90000));
  policy.photoFinished(90000); // 连接超时之后也返回自动休眠。
  assert(!policy.hasPendingPhoto());
  assert(!policy.shouldAutoSleep(99999));
  assert(policy.shouldAutoSleep(100000));
  assert(!policy.shouldAutoSleep(100000, true)); // 保持BLE连接时不按十秒计时进入深睡。
  assert(!policy.shouldAutoSleep(200000, true));

  policy.requestPhoto(100001);
  assert(!policy.shouldAutoSleep(110001));
  policy.photoFinished(115000); // 慢速拍摄/发送结束才开始计时。
  assert(!policy.shouldAutoSleep(124999));
  assert(policy.shouldAutoSleep(125000));
  policy.noteActivity(124000); // 拨动/按住任一按钮，重置空闲计时。
  assert(!policy.shouldAutoSleep(125000));
  assert(policy.shouldAutoSleep(134000));

  policy.requestPhoto(140000);
  policy.cancelPhoto(); // 手动休眠取消未开始的拍照，重连后不会偷偷补拍。
  assert(!policy.hasPendingPhoto());

  PowerPolicy rollover(10000, 30000);
  const uint32_t nearWrap = UINT32_MAX - 1000;
  rollover.requestPhoto(nearWrap);
  assert(!rollover.connectionTimedOut(nearWrap + 29999));
  assert(rollover.connectionTimedOut(nearWrap + 30000));
  rollover.photoFinished(nearWrap + 30000);
  assert(!rollover.shouldAutoSleep(nearWrap + 39999));
  assert(rollover.shouldAutoSleep(nearWrap + 40000));
  std::puts("Power policy tests passed.");
}
