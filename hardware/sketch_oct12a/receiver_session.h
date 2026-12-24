#pragma once
#include <cstdint>

// A photo chooses one BLE connection. If that connection disappears, never
// reroute its image to a newly connected terminal, including on BLE fallback.
class PhotoReceiverSession {
 public:
  PhotoReceiverSession(uint32_t generation, bool connected)
      : generation_(generation), selected_(connected) {}
  void select(uint32_t generation, bool connected) {
    if (!selected_ && connected) { generation_ = generation; selected_ = true; }
  }
  bool matches(uint32_t generation, bool connected) const {
    return selected_ && connected && generation_ == generation;
  }
  bool cancelled(uint32_t generation, bool connected, bool sleeping) const {
    return sleeping || (selected_ && !matches(generation, connected));
  }
  uint32_t generation() const { return generation_; }
 private:
  uint32_t generation_;
  bool selected_;
};
