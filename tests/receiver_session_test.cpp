#include <cassert>
#include "../hardware/sketch_oct12a/receiver_session.h"

int main() {
  PhotoReceiverSession photo(10, true);
  assert(photo.matches(10, true));
  assert(!photo.cancelled(10, true, false));
  assert(photo.cancelled(10, true, true));
  assert(photo.cancelled(10, false, false));
  photo.select(12, true); // A new terminal must not receive the previous photo.
  assert(photo.generation() == 10);
  assert(!photo.matches(12, true));
  assert(photo.cancelled(12, true, false));

  PhotoReceiverSession offlinePhoto(20, false);
  assert(!offlinePhoto.cancelled(20, false, false));
  assert(!offlinePhoto.matches(20, false));
  offlinePhoto.select(21, false);
  offlinePhoto.select(22, true); // First receiver for a photo taken while offline.
  assert(offlinePhoto.matches(22, true));
  offlinePhoto.select(24, true);
  assert(offlinePhoto.cancelled(24, true, false));
  assert(offlinePhoto.generation() == 22);
}
