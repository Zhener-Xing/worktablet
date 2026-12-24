#pragma once
#include <WiFi.h>
#include <NetworkClientSecure.h>
#include "esp_wifi.h"
#include "mbedtls/sha256.h"
#include "wifi_config.h"
#include "short_recording.h"

enum class WifiMedia { Photo, Audio };

// All methods run on loop(), after camera standby; BLE callbacks never touch Wi-Fi.
class WifiPhotoTransport {
 public:
  void configure(const WifiPhotoConfig& config, uint32_t generation = 0) {
    config_ = config; generation_ = generation; retryAt_ = 0; usable_ = false; lastChannel_ = 0;
    probePending_ = config.enabled;
  }
  bool probeDue(uint32_t generation) const {
    return probePending_ && generation_ == generation && due() &&
           !missing_.recent(config_.ssid, millis());
  }
  bool probeDeferred() const { return probePending_ && missing_.recent(config_.ssid, millis()); }
  bool enabled(uint32_t generation) const { return config_.enabled && usable_ && generation_ == generation; }
  int scannedAps() const { return scannedAps_; }
  int targetAps() const { return targetAps_; }
  bool due() const { return !retryAt_ || static_cast<int32_t>(millis() - retryAt_) >= 0; }
  template <typename Cancelled>
  bool send(const uint8_t* photo, size_t length, const char* id,
            Cancelled cancelled, void (*status)(const char*), WifiMedia media = WifiMedia::Photo) {
    if (!config_.enabled || !due() || cancelled()) return false;
    const bool audio = photo && media == WifiMedia::Audio;
    if (!photo) probePending_ = false;
    if ((!photo && length) || (photo && (!length || length >
        (audio ? ShortRecording::maxWavBytes : static_cast<size_t>(512*1024))))) return false;
    const uint32_t started = millis();
    const uint32_t budget = photo ? (audio ? 18000 : 13000) : 21000;
    uint32_t scanMs = 0, joinMs = 0, hashMs = 0, connectMs = 0, uploadMs = 0, ackMs = 0, closeMs = 0;
    bool ok = false;
    status("joining");
    WiFi.persistent(false); // Password/key live only in RAM; Mac re-provisions over BLE.
    WiFi.setAutoReconnect(false);
    WiFi.mode(WIFI_STA);
    // Only bounded media transfers request low latency. Camera and microphone
    // are already stopped; every exit still turns Wi-Fi fully off below.
    WiFi.setSleep(photo == nullptr);
    wifi_ps_type_t powerSave = WIFI_PS_MIN_MODEM;
    esp_wifi_get_ps(&powerSave);
    // NJU is in China; include legal channels 12/13 instead of the world default 1-11.
    // Do not apply a guessed region to arbitrary networks.
    if (!strcmp(config_.ssid, "NJU-WLAN")) esp_wifi_set_country_code("CN", true);
    // Start later photos at the last working channel, stopping at the first
    // matching AP. No BSSID pin: other channels/APs remain available if it moves.
    uint8_t hintChannel = photo ? lastChannel_ : 0;
    WiFi.setScanMethod(hintChannel ? WIFI_FAST_SCAN : WIFI_ALL_CHANNEL_SCAN);
    const uint32_t initMs = millis() - started;
    bool targetSeen = true;
    if (!photo) {
      status("scanning");
      scannedAps_ = targetAps_ = -1;
      // Count all APs without exposing nearby SSIDs; distinguish radio/scan failure from no target.
      WiFi.scanNetworks(true, true, false, 120);
      const uint32_t scanStarted = millis();
      int count = WiFi.scanComplete();
      while (count == WIFI_SCAN_RUNNING && !cancelled() && millis()-scanStarted < 9000) {
        delay(25); count = WiFi.scanComplete();
      }
      if (count == WIFI_SCAN_RUNNING) esp_wifi_scan_stop();
      wifi_country_t country = {};
      esp_wifi_get_country(&country);
      scannedAps_ = count;
      targetAps_ = count < 0 ? -1 : 0;
      for (int i=0; i<count; ++i) if (WiFi.SSID(i) == config_.ssid) {
        if (!targetAps_) hintChannel = WiFi.channel(i);
        ++targetAps_;
      }
      Serial.printf("2.4GHz scan: total=%d target=%d country=%c%c channels=%u-%u\n", count, targetAps_,
                    country.cc[0], country.cc[1], country.schan, country.schan+country.nchan-1);
      for (int i=0; i<count; ++i) if (WiFi.SSID(i) == config_.ssid) Serial.printf("Target AP: channel=%ld RSSI=%ld auth=%d\n",
                                            (long)WiFi.channel(i), (long)WiFi.RSSI(i), (int)WiFi.encryptionType(i));
      targetSeen = targetAps_ != 0;
      WiFi.scanDelete();
      if (!cancelled() && count >= 0) {
        if (targetSeen) missing_.clear();
        else missing_.miss(config_.ssid, millis());
      }
      if (!targetSeen) status("no_2g_ap");
      if (hintChannel) WiFi.setScanMethod(WIFI_FAST_SCAN);
      scanMs = millis() - scanStarted;
    }
    const uint32_t joinStarted = millis();
    if (targetSeen && !cancelled()) WiFi.begin(config_.ssid, config_.password[0] ? config_.password : nullptr, hintChannel);
    while (targetSeen && WiFi.status() != WL_CONNECTED && !cancelled() && millis()-joinStarted < 6500) delay(25);
    joinMs = millis() - joinStarted;
    if (WiFi.status() == WL_CONNECTED && !cancelled()) {
      lastChannel_ = WiFi.channel();
      status("connecting");
      char digest[65] = {};
      const uint32_t hashStarted = millis();
      if (photo) {
        uint8_t hash[32];
        mbedtls_sha256(photo, length, hash, 0);
        for (size_t i=0; i<32; ++i) snprintf(digest+2*i, 3, "%02x", hash[i]);
      }
      hashMs = millis() - hashStarted;
      for (uint8_t host=0; host<config_.hostCount && !cancelled() && millis()-started < budget; ++host) {
        NetworkClientSecure client;
        client.setPreSharedKey("worktablet-v1", config_.key);
        client.setHandshakeTimeout(2);
        client.setTimeout(1500);
        IPAddress address(config_.hosts[host]);
        const uint32_t connectStarted = millis();
        bool connectionOk = client.connect(address, config_.port, 1000);
        connectMs += millis() - connectStarted;
        if (!connectionOk || cancelled()) {
          const uint32_t closeStarted = millis();
          client.stop(); closeMs += millis() - closeStarted;
          continue;
        }
        status(photo ? (audio ? "audio_sending" : "sending") : "probing");
        String headers = String("POST ") + (photo ? (audio ? "/v1/audio" : "/v1/photo") : "/v1/probe") + " HTTP/1.1\r\nHost: " +
                         address.toString() + ":" + String(config_.port) +
                         "\r\nConnection: close\r\nContent-Type: " + (audio ? "audio/wav" : "image/jpeg") +
                         "\r\nContent-Length: " + String(length) + "\r\n";
        if (photo) headers += String("X-Worktablet-Id: ") + id + "\r\nX-Worktablet-SHA256: " + digest + "\r\n";
        headers += "\r\n";
        const uint32_t uploadStarted = millis();
        bool written = client.write(reinterpret_cast<const uint8_t*>(headers.c_str()), headers.length()) == headers.length();
        size_t offset = 0;
        while (written && offset < length && !cancelled() && millis()-started < budget) {
          size_t count = min(static_cast<size_t>(4096), length-offset);
          size_t sent = client.write(photo+offset, count);
          if (!sent) { written = false; break; }
          offset += sent;
          delay(1);
        }
        uploadMs += millis() - uploadStarted;
        const uint32_t ackStarted = millis();
        if (written && offset == length && !cancelled()) {
          // Only a complete TLS-authenticated response confirms save/probe.
          String response = client.readStringUntil('\n');
          ok = response == "HTTP/1.1 204 No Content\r" && !cancelled();
        }
        ackMs += millis() - ackStarted;
        const uint32_t closeStarted = millis();
        client.stop();
        closeMs += millis() - closeStarted;
        if (ok) break;
      }
      if (!ok && !cancelled()) status("unreachable");
    } else if (!cancelled() && targetSeen) status("join_failed");
    const uint32_t stopStarted = millis();
    WiFi.disconnect(true, false);
    bool radioOff = WiFi.mode(WIFI_OFF);
    const uint32_t stopMs = millis() - stopStarted;
    if (cancelled()) ok = false;
    usable_ = ok && radioOff;
    if (!radioOff) { config_.enabled = false; status("radio_error"); }
    else if (cancelled()) status("cancelled");
    else if (ok) status(photo ? (audio ? "audio_sent" : "sent") : "ready");
    // Only an interrupted probe gets requeued. A real network failure does
    // not cause autonomous scans. A generation change clears the queue.
    if (!photo && cancelled() && radioOff) probePending_ = true;
    retryAt_ = ok ? 0 : millis() + (probePending_ ? 2000 : 60000);
    Serial.printf("WiFi %s: %s, %lu ms; radio off=%d.\n", photo ? (audio ? "audio" : "photo") : "probe", ok ? "OK" : "FAILED",
                  (unsigned long)(millis()-started), radioOff);
    Serial.printf("WiFi timing ms: init=%lu scan=%lu join_dhcp=%lu hash=%lu tcp_tls=%lu upload=%lu ack=%lu close=%lu radio_off=%lu hint_channel=%u ps=%d\n",
                  (unsigned long)initMs, (unsigned long)scanMs, (unsigned long)joinMs,
                  (unsigned long)hashMs, (unsigned long)connectMs, (unsigned long)uploadMs,
                  (unsigned long)ackMs, (unsigned long)closeMs, (unsigned long)stopMs, hintChannel, (int)powerSave);
    return ok;
  }
 private:
  MissingAccessPoint missing_;
  bool probePending_ = false;
  WifiPhotoConfig config_;
  uint32_t generation_ = 0;
  uint32_t retryAt_ = 0;
  bool usable_ = false; // Never add a failed association delay to every photo; UI retry re-runs the probe.
  int scannedAps_ = -1, targetAps_ = -1;
  uint8_t lastChannel_ = 0;
};
