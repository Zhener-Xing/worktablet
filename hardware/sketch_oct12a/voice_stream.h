#pragma once
#include "short_recording.h"

// IMA ADPCM, 4 bits/sample, low nibble first. Predictor and index restart
// at zero per utterance. A missing block invalidates the whole stream.
class VoiceStream {
 public:
  static constexpr size_t blockBytes = 512; // 16 ms at 16 kHz
  static constexpr size_t packetBytes = 22 + blockBytes / 4;
  size_t sent = 0;
  uint8_t packet[packetBytes] = {};

  template<class Notify>
  bool pump(const uint8_t* pcm, size_t count, const uint8_t* id, Notify notify) {
    if (sent + blockBytes > count) return false;
    if (!prepared_) {
      header(0xfc, id);
      for (size_t i=0; i<blockBytes; i+=4) {
        uint8_t lo = encode(pcm+sent+i);
        packet[22+i/4] = lo | (encode(pcm+sent+i+2) << 4);
      }
      prepared_ = true;
    }
    if (!notify(packet,packetBytes)) return false;
    prepared_ = false;
    sent += blockBytes;
    return true;
  }
  void finish(const uint8_t* id) { header(0xfb,id); }
 private:
  int prediction_ = 0, index_ = 0;
  bool prepared_ = false;
  void header(uint8_t type,const uint8_t* id) {
    packet[0] = type; packet[1] = 0xff;
    memcpy(packet+2,id,16);
    ShortRecording::little32(packet+18,sent);
  }
  uint8_t encode(const uint8_t* sample) {
    static const int shifts[] = {-1,-1,-1,-1,2,4,6,8};
    static const int steps[] = {
      7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,
      118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,
      876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,
      4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,
      18500,20350,22385,24623,27086,29794,32767};
    int diff = static_cast<int16_t>(sample[0] | (sample[1]<<8)) - prediction_;
    uint8_t code = diff < 0 ? 8 : 0;
    if (diff < 0) diff = -diff;
    int step = steps[index_], delta = step >> 3;
    for (int bit=4;bit;bit>>=1,step>>=1) {
      if (diff >= step) { diff -= step; delta += step; code |= bit; }
    }
    prediction_ += code & 8 ? -delta : delta;
    if (prediction_ < -32768) prediction_ = -32768;
    if (prediction_ > 32767) prediction_ = 32767;
    index_ += shifts[code & 7];
    if (index_ < 0) index_ = 0;
    if (index_ > 88) index_ = 88;
    return code;
  }
};
