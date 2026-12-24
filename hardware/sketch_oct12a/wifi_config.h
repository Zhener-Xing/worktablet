#pragma once
#include <cstddef>
#include <cstdint>
#include <cstring>

// Versioned, bounded binary message delivered by encrypted BLE writes.
// v1: version, enabled, ssidLength, passwordLength, portLE16, hosts, reserved,
//     32-byte TLS key, 4 bytes per IPv4 host, UTF-8 SSID, optional WPA password.
struct WifiPhotoConfig {
  bool enabled = false;
  uint16_t port = 0;
  uint8_t hostCount = 0;
  uint8_t hosts[4][4] = {};
  char ssid[33] = {};
  char password[65] = {}; // Up to 64 hex PSK digits plus the C-string terminator.
  char key[65] = {};
};

// Cache only a completed, negative scan. Never reuse a peer, key, or positive
// reachability result across sessions. A different network is always eligible.
class MissingAccessPoint {
 public:
  void miss(const char* ssid, uint32_t now) {
    if (!ssid[0] || strlen(ssid) >= sizeof(name_)) return;
    strcpy(name_, ssid);
    at_ = now;
  }
  bool recent(const char* ssid, uint32_t now) const {
    return name_[0] && now - at_ < 60000 && !strcmp(name_, ssid);
  }
  void clear() { name_[0] = 0; }
 private:
  char name_[33] = {};
  uint32_t at_ = 0;
};

inline bool parseWifiConfig(const uint8_t* data, size_t length, WifiPhotoConfig& out) {
  if (!data || length < 2 || data[0] != 1 || data[1] > 1) return false;
  WifiPhotoConfig next;
  if (!data[1]) {
    if (length != 2) return false;
    out = next;
    return true;
  }
  if (length < 44 || data[2] == 0 || data[2] > 32 || data[3] > 64 ||
      (data[3] > 0 && data[3] < 8) || data[6] == 0 || data[6] > 4 || data[7] != 0) return false;
  const size_t strings = 40 + 4 * data[6];
  if (length != strings + data[2] + data[3]) return false;
  next.port = data[4] | (static_cast<uint16_t>(data[5]) << 8);
  if (!next.port) return false;
  next.hostCount = data[6];
  uint8_t keyBits = 0;
  const char* hex = "0123456789abcdef";
  for (size_t i = 0; i < 32; ++i) {
    keyBits |= data[8 + i];
    next.key[2*i] = hex[data[8+i] >> 4];
    next.key[2*i+1] = hex[data[8+i] & 15];
  }
  if (!keyBits) return false;
  for (size_t i = 0; i < next.hostCount; ++i) {
    const uint8_t* ip = data + 40 + i * 4;
    if (!ip[0] || ip[0] == 127 || ip[0] >= 224 ||
        (ip[0] == 169 && ip[1] == 254)) return false;
    memcpy(next.hosts[i], ip, 4);
  }
  for (size_t i = strings; i < length; ++i) if (data[i] == 0) return false;
  for (size_t i = strings + data[2]; i < length; ++i) {
    const uint8_t ch = data[i];
    if (ch < 32 || ch > 126) return false;
    if (data[3] == 64 && !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')))
      return false;
  }
  memcpy(next.ssid, data + strings, data[2]);
  memcpy(next.password, data + strings + data[2], data[3]);
  next.enabled = true;
  out = next; // Commit only after full validation; invalid writes retain old config.
  return true;
}

class WifiConfigAssembler {
 public:
  void reset() { memset(bytes_, 0, sizeof(bytes_)); expected_ = used_ = sequence_ = 0; }
  // 1 + LE16 length begins, 2 + sequence + <=18 bytes appends, 3 commits.
  bool receive(const uint8_t* data, size_t length, uint32_t now, WifiPhotoConfig& out) {
    if (!data || !length) { reset(); return false; }
    if (expected_ && now - started_ > 10000) reset();
    if (data[0] == 1 && length == 3) {
      reset();
      expected_ = data[1] | (static_cast<size_t>(data[2]) << 8);
      if (expected_ < 2 || expected_ > sizeof(bytes_)) { reset(); return false; }
      started_ = now;
    } else if (data[0] == 2 && length >= 3 && length <= 20 && expected_ &&
               data[1] == sequence_ && used_ + length - 2 <= expected_) {
      memcpy(bytes_ + used_, data + 2, length - 2);
      used_ += length - 2;
      ++sequence_;
    } else if (data[0] == 3 && length == 1 && expected_ && used_ == expected_) {
      bool valid = parseWifiConfig(bytes_, used_, out);
      reset();
      return valid;
    } else { reset(); }
    return false;
  }
 private:
  uint8_t bytes_[160] = {};
  size_t expected_ = 0, used_ = 0;
  uint8_t sequence_ = 0;
  uint32_t started_ = 0;
};
