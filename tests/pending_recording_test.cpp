#include "../hardware/sketch_oct12a/pending_recording.h"
#include <cassert>
#include <cstring>

int main() {
  PendingRecording clip;
  assert(!clip.canSend(1, true, true));
  clip.remember(1, true);
  assert(!clip.canSend(1, true, false)); // retain while Wi-Fi is unavailable
  assert(clip.canSend(1, true, true));
  clip.sending(); clip.finished(false);
  assert(!clip.canSend(1, true, true)); // no repeated radio wake-ups after failure
  clip.retry(1, true);
  assert(clip.canSend(1, true, true));
  clip.sending(); clip.finished(true);
  clip.retry(1, true);
  assert(!clip.canSend(1, true, true)); // successful recordings are not resent
  assert(!strcmp(clip.state(), "sent"));

  clip.remember(2, true);
  clip.observe(2, false);
  clip.retry(3, true);
  assert(!clip.canSend(3, true, true));
  assert(!strcmp(clip.state(), "receiver_lost"));
  clip.remember(4, true);
  clip.sending(); clip.finished(false); clip.observe(5, true);
  clip.retry(5, true);
  assert(!clip.canSend(5, true, true)); // switching during upload never reroutes

  clip.remember(6, false);
  clip.retry(7, true);
  assert(!clip.canSend(7, true, true)); // offline recordings stay local
  assert(!strcmp(clip.state(), "local_only"));
  clip.remember(7, true); // a new recording belongs to the new connection
  assert(clip.canSend(7, true, true));
}
