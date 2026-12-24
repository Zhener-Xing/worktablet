#pragma once
#include <cstdint>

// One retained recording, owned by the BLE session present when recording starts.
// Retry only after an explicit successful Wi-Fi probe, never in a hot retry loop.
class PendingRecording {
 public:
  void remember(uint32_t generation, bool connected) {
    generation_ = generation; armed_ = connected;
    state_ = connected ? State::Pending : State::LocalOnly;
  }
  void observe(uint32_t generation, bool connected) {
    if ((state_ == State::Pending || state_ == State::Sending) &&
        (!connected || generation != generation_)) {
      state_ = State::ReceiverLost; armed_ = false;
    }
  }
  void retry(uint32_t generation, bool connected) {
    observe(generation, connected);
    if (state_ == State::Pending) armed_ = true;
  }
  bool canSend(uint32_t generation, bool connected, bool wifiReady) const {
    return state_ == State::Pending && armed_ && connected && generation == generation_ && wifiReady;
  }
  void sending() { state_ = State::Sending; armed_ = false; }
  void finished(bool success) { state_ = success ? State::Sent : State::Pending; }
  uint32_t generation() const { return generation_; }
  const char* state() const {
    switch (state_) {
      case State::Pending: return "pending";
      case State::Sending: return "sending";
      case State::Sent: return "sent";
      case State::LocalOnly: return "local_only";
      case State::ReceiverLost: return "receiver_lost";
      default: return "empty";
    }
  }
 private:
  enum class State { Empty, Pending, Sending, Sent, LocalOnly, ReceiverLost };
  State state_ = State::Empty;
  uint32_t generation_ = 0;
  bool armed_ = false;
};
