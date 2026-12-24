// Exercise the firmware encoder with synthetic 16 kHz mono WAV data.
#include "../hardware/sketch_oct12a/voice_stream.h"
#include <cstdio>
#include <cassert>
int main() {
  uint8_t header[44], id[16] = {}, chunk[512];
  assert(fread(header,1,44,stdin) == 44);
  VoiceStream live;
  while (fread(chunk,1,512,stdin) == 512) {
    // Simulate backpressure. The exact same block must be retried, not re-encoded.
    static uint8_t pcm[640000];
    assert(live.sent + 512 <= sizeof(pcm));
    memcpy(pcm+live.sent,chunk,512);
    auto before = live.sent;
    assert(!live.pump(pcm,before+512,id,[](const uint8_t*,size_t){return false;}));
    assert(live.sent == before);
    assert(live.pump(pcm,before+512,id,[](const uint8_t* p,size_t n){return fwrite(p,1,n,stdout)==n;}));
  }
  live.finish(id);
  assert(fwrite(live.packet,1,22,stdout)==22);
}
