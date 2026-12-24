#pragma once
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <cmath>

namespace ShortRecording {
constexpr uint32_t sampleRate = 16000;
constexpr uint32_t maxMs = 20000;
constexpr size_t headerBytes = 44;
constexpr size_t maxPcmBytes = sampleRate * 2 * maxMs / 1000;
constexpr size_t maxWavBytes = headerBytes + maxPcmBytes;
constexpr size_t meterBytes = 2560; // 80 ms, 250 readings for a full question.
static_assert(maxPcmBytes / meterBytes <= 250, "Reserved meter state values");
// AC RMS: remove the microphone's DC offset before applying a speech dB scale.
inline uint8_t meterLevel(const uint8_t* pcm, size_t bytes) {
  if (!pcm || bytes < 4 || bytes > meterBytes || bytes % 2) return 0;
  int32_t sum = 0;
  int64_t squares = 0;
  for (size_t i=0; i<bytes; i+=2) {
    const int32_t value = static_cast<int16_t>(pcm[i] | (pcm[i+1] << 8));
    sum += value;
    squares += value*value;
  }
  const float n = bytes/2;
  const float variance = (squares - static_cast<int64_t>(sum)*sum/(bytes/2)) / n;
  if (variance <= 256) return 0;
  const float level = (10.0f*log10f(variance)-24.08f)*255.0f/54.0f;
  return level >= 255 ? 255 : static_cast<uint8_t>(level);
}

inline bool atLimit(uint32_t started, uint32_t now, size_t pcmBytes) {
  return now - started >= maxMs || pcmBytes >= maxPcmBytes;
}
inline size_t nextRead(size_t pcmBytes, size_t blockBytes) {
  if (pcmBytes >= maxPcmBytes) return 0;
  size_t left = maxPcmBytes - pcmBytes;
  return (left < blockBytes ? left : blockBytes) & ~static_cast<size_t>(1);
}
inline void little16(uint8_t* out, uint16_t value) {
  out[0] = value & 255; out[1] = value >> 8;
}
inline void little32(uint8_t* out, uint32_t value) {
  for (unsigned i = 0; i < 4; ++i) out[i] = (value >> (8*i)) & 255;
}
inline bool wavHeader(uint8_t* out, size_t pcmBytes) {
  if (!out || !pcmBytes || pcmBytes > maxPcmBytes || pcmBytes % 2) return false;
  memset(out, 0, headerBytes);
  memcpy(out, "RIFF", 4); little32(out+4, pcmBytes+36); memcpy(out+8, "WAVEfmt ", 8);
  little32(out+16, 16); little16(out+20, 1); little16(out+22, 1);
  little32(out+24, sampleRate); little32(out+28, sampleRate*2);
  little16(out+32, 2); little16(out+34, 16);
  memcpy(out+36, "data", 4); little32(out+40, pcmBytes);
  return true;
}
inline uint32_t crc32(const uint8_t* data, size_t size) {
  uint32_t crc = 0xffffffff;
  for (size_t i=0; i<size; ++i) {
    crc ^= data[i];
    for (unsigned bit=0; bit<8; ++bit) crc = (crc >> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return ~crc;
}
}
