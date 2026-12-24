#include "../hardware/sketch_oct12a/short_recording.h"
#include "../hardware/sketch_oct12a/button_gesture.h"
#include <cassert>
#include <cstdio>

static uint32_t read32(const uint8_t* bytes) {
  return bytes[0] | (uint32_t(bytes[1]) << 8) | (uint32_t(bytes[2]) << 16) | (uint32_t(bytes[3]) << 24);
}
int main() {
  using namespace ShortRecording;
  assert(maxPcmBytes == 640000 && maxWavBytes == 640044);
  uint8_t block[meterBytes] = {};
  assert(meterLevel(block,sizeof(block)) == 0);
  memset(block,0x7f,sizeof(block));
  assert(meterLevel(block,sizeof(block)) == 0);
  for (size_t i=0; i<sizeof(block); i+=2) little16(block+i,(i%4) ? 400 : -400);
  const auto voice = meterLevel(block,sizeof(block));
  assert(voice > 0 && voice < 255);
  for (size_t i=0; i<sizeof(block); i+=2) little16(block+i,(i%4) ? 32767 : -32768);
  assert(meterLevel(block,sizeof(block)) == 255);
  size_t bytes = 0;
  while (nextRead(bytes, 512)) bytes += nextRead(bytes, 512);
  assert(bytes == maxPcmBytes);
  assert(nextRead(maxPcmBytes+512, 512) == 0);
  assert(atLimit(100, 20100, 0));
  assert(!atLimit(100, 20099, 0));
  assert(atLimit(UINT32_MAX-50, uint32_t(UINT32_MAX-50+20000u), 0));
  uint8_t header[44];
  assert(wavHeader(header, maxPcmBytes));
  assert(read32(header+4) == 640036 && read32(header+40) == 640000);
  assert(read32(header+24) == 16000 && header[22] == 1 && header[34] == 16);
  assert(!wavHeader(header, 0) && !wavHeader(header, 639999) && !wavHeader(header, 640002));
  assert(wavHeader(header, 32000) && read32(header+40) == 32000);
  assert(crc32(reinterpret_cast<const uint8_t*>("123456789"), 9) == 0xcbf43926);

  ButtonGesture media(35, D0_RECORD_HOLD_MS);
  media.reset(false, 0);
  media.update(true, 100); media.update(true, 135);
  assert(media.update(false, 599) == ButtonEvent::None);
  assert(media.update(false, 634) == ButtonEvent::ShortPress); // 499 ms, excluding release debounce
  assert(!media.isLongPressHeld());
  media.reset(false, 0);
  media.update(true, 100); media.update(true, 135);
  assert(media.update(true, 599) == ButtonEvent::None);
  assert(!media.isLongPressHeld());
  assert(media.update(true, 600) == ButtonEvent::LongPress); // start while still held
  assert(media.isLongPressHeld());
  media.update(false, 700); media.update(true, 720); // contact bounce
  assert(media.isLongPressHeld());
  assert(media.update(true, 2100) == ButtonEvent::None);
  media.update(false, 2200);
  assert(media.isLongPressHeld());
  assert(media.update(false, 2235) == ButtonEvent::None); // release stops without a photo
  assert(!media.isLongPressHeld());
  media.update(true, 5000); media.update(true, 5035);
  media.update(false, 5200);
  assert(media.update(false, 5235) == ButtonEvent::ShortPress); // next tap takes a photo
  assert(media.update(false, 5300) == ButtonEvent::None);
  media.update(true, 6000); media.update(true, 6035);
  media.update(false, 6501); // missed threshold while polling, already released
  assert(media.update(false, 6536) == ButtonEvent::LongPress);
  assert(!media.isLongPressHeld());
  media.update(true, 7000); media.update(true, 7035);
  assert(media.update(true, 7500) == ButtonEvent::LongPress);
  assert(media.update(true, 28000) == ButtonEvent::None); // no restart after the 20s limit
  media.update(false, 28100);
  assert(media.update(false, 28135) == ButtonEvent::None);
  assert(!media.isLongPressHeld());
  std::puts("20-second recording bounds, WAV/CRC and button gestures passed.");
}
