#include "capture.h"

namespace glicsense {
namespace {
constexpr uint32_t CLEAR_FINGER_MS = 400;
constexpr uint32_t FINISH_DISPLAY_MS = 2000;
}

void Capture::enter(Phase phase, uint32_t now) {
  phase_ = phase;
  phaseAt_ = now;
  windowStarted_ = false;
}

void Capture::start(uint32_t now, const Timing& timing) {
  *this = Capture{};
  origin_ = now;
  timing_ = timing;
  enter(Phase::WaitingFinger, now);
}

void Capture::observe(uint32_t now, const FingerReading& reading) {
  if (phase_ != Phase::WaitingFinger && phase_ != Phase::Stabilizing && phase_ != Phase::Collecting) return;
  if (!reading.sensorsAvailable) {
    fail(now, Failure::Sensor);
    return;
  }
  if (reading.qualityFault) {
    fail(now, Failure::Quality);
    return;
  }
  if (phase_ == Phase::WaitingFinger) {
    if (elapsed(now) >= timing_.waitFingerMs) {
      fail(now, Failure::FingerTimeout);
      return;
    }
    if (!reading.freshPresence) {
      seenAbsence_ = false;
      stableCandidate_ = false;
      return;
    }
    if (!reading.finger) {
      if (!seenAbsence_) fingerChangedAt_ = now;
      seenAbsence_ = true;
      stableCandidate_ = false;
      if (now - fingerChangedAt_ >= CLEAR_FINGER_MS) clearFinger_ = true;
    } else {
      seenAbsence_ = false;
      if (!clearFinger_) return;
      if (!stableCandidate_) fingerChangedAt_ = now;
      stableCandidate_ = true;
      if (now - fingerChangedAt_ >= timing_.fingerStableMs) enter(Phase::Stabilizing, now);
    }
    return;
  }
  if (!reading.finger) {
    fail(now, Failure::FingerRemoved);
    return;
  }
  if (!windowStarted_) return;
  if (phase_ == Phase::Stabilizing && now - windowAt_ >= timing_.stabilizationMs) {
    enter(Phase::Collecting, now);
  } else if (phase_ == Phase::Collecting && now - windowAt_ >= timing_.collectionMs) {
    duration_ = now - captureAt_;
    enter(Phase::Processing, now);
  }
}

void Capture::acknowledge(Phase phase, uint32_t now) {
  if (phase != phase_) return;
  if ((phase == Phase::Stabilizing || phase == Phase::Collecting) && !windowStarted_) {
    windowStarted_ = true;
    windowAt_ = now;
    if (phase == Phase::Collecting) {
      captureAt_ = now;
      captureStarted_ = true;
    }
  } else if (phase == Phase::Processing) {
    enter(Phase::Uploading, now);
  } else if (phase == Phase::Uploading) {
    enter(Phase::Completed, now);
  }
}

void Capture::fail(uint32_t now, Failure reason) {
  if (phase_ == Phase::Failed || phase_ == Phase::Idle || phase_ == Phase::Completed) return;
  if (phase_ == Phase::Collecting && captureStarted_) duration_ = now - captureAt_;
  failure_ = reason;
  enter(Phase::Failed, now);
}

void Capture::confirmFailure(uint32_t now) {
  if (phase_ != Phase::Failed) return;
  confirmedFailure_ = true;
  phaseAt_ = now;
}

bool Capture::release(uint32_t now, const FingerReading& reading) {
  if (!(phase_ == Phase::Completed || (phase_ == Phase::Failed && confirmedFailure_))) return false;
  // Um sensor desligado não confirma retirada após uma coleta concluída.
  if (phase_ == Phase::Completed && (!reading.sensorsAvailable || !reading.freshPresence || reading.finger)) return false;
  if (now - phaseAt_ < FINISH_DISPLAY_MS) return false;
  enter(Phase::Idle, now);
  return true;
}

bool Capture::quiet() const {
  return windowStarted_ && (phase_ == Phase::Stabilizing || phase_ == Phase::Collecting);
}

bool Capture::sampleDue(uint32_t now) const {
  return phase_ == Phase::Collecting && windowStarted_ &&
    sampleTime(now) < timing_.collectionMs && sampleTime(now) >= nextSampleOffset_;
}

void Capture::sampled(uint32_t now) {
  nextSampleOffset_ = (sampleTime(now) / timing_.intervalMs + 1) * timing_.intervalMs;
}

uint32_t Capture::secondsLeft(uint32_t now) const {
  const uint32_t duration = phase_ == Phase::Stabilizing ? timing_.stabilizationMs : timing_.collectionMs;
  const uint32_t elapsedMs = windowStarted_ ? now - windowAt_ : 0;
  return elapsedMs < duration ? (duration - elapsedMs + 999) / 1000 : 0;
}

}  // namespace glicsense
