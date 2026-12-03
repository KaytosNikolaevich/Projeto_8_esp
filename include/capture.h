#pragma once

#include <stdint.h>

namespace glicsense {

enum class Phase : uint8_t {
  Idle, WaitingFinger, Stabilizing, Collecting, Processing, Uploading, Completed, Failed
};

enum class Failure : uint8_t {
  None, FingerRemoved, FingerTimeout, Sensor, Quality, BufferFull, ResultRejected, Network
};

struct Timing {
  uint32_t fingerStableMs;
  uint32_t stabilizationMs;
  uint32_t collectionMs;
  uint32_t intervalMs;
  uint32_t waitFingerMs;
  uint32_t leaseMs;
};

struct FingerReading {
  bool finger;
  bool sensorsAvailable;
  bool qualityFault;
  bool freshPresence;
};

class Capture {
 public:
  void start(uint32_t now, const Timing& timing);
  void observe(uint32_t now, const FingerReading& reading);
  void acknowledge(Phase phase, uint32_t now);
  void fail(uint32_t now, Failure reason);
  void confirmFailure(uint32_t now);
  bool release(uint32_t now, const FingerReading& reading);
  bool sampleDue(uint32_t now) const;
  void sampled(uint32_t now);
  bool quiet() const;
  bool captureStarted() const { return captureStarted_; }
  bool needsRemoval() const { return !clearFinger_; }
  Phase phase() const { return phase_; }
  Failure failure() const { return failure_; }
  const Timing& timing() const { return timing_; }
  uint32_t elapsed(uint32_t now) const { return now - origin_; }
  uint32_t phaseElapsed() const { return elapsed(phaseAt_); }
  uint32_t captureElapsed() const { return elapsed(captureAt_); }
  uint32_t sampleTime(uint32_t now) const { return now - captureAt_; }
  uint32_t duration() const { return duration_; }
  uint32_t secondsLeft(uint32_t now) const;

 private:
  void enter(Phase phase, uint32_t now);

  Timing timing_{};
  Phase phase_ = Phase::Idle;
  Failure failure_ = Failure::None;
  uint32_t origin_ = 0;
  uint32_t phaseAt_ = 0;
  uint32_t windowAt_ = 0;
  uint32_t captureAt_ = 0;
  uint32_t duration_ = 0;
  uint32_t nextSampleOffset_ = 0;
  uint32_t fingerChangedAt_ = 0;
  bool windowStarted_ = false;
  bool captureStarted_ = false;
  bool seenAbsence_ = false;
  bool stableCandidate_ = false;
  bool clearFinger_ = false;
  bool confirmedFailure_ = false;
};

}  // namespace glicsense
