#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include "capture.h"

using namespace glicsense;

namespace {
const Timing timing{1000, 5000, 30000, 500, 60000, 90000};
const FingerReading nobody{false, true, false, true};
const FingerReading finger{true, true, false, true};

void waitForFinger(Capture& capture, uint32_t t) {
  capture.start(t, timing);
  capture.observe(t + 10, finger);
  capture.observe(t + 1300, finger);
  assert(capture.phase() == Phase::WaitingFinger && capture.needsRemoval());
  capture.observe(t + 1500, nobody);
  capture.observe(t + 1900, nobody);
  assert(!capture.needsRemoval());
  capture.observe(t + 2000, finger);
  capture.observe(t + 2800, finger);
  assert(capture.phase() == Phase::WaitingFinger);
  capture.observe(t + 3000, finger);
  assert(capture.phase() == Phase::Stabilizing && !capture.quiet());
}

void nominalCycleWithDelayedAcknowledgments() {
  Capture capture;
  const uint32_t origin = UINT32_MAX - 4000;
  waitForFinger(capture, origin);
  capture.observe(origin + 8500, finger);
  assert(capture.phase() == Phase::Stabilizing && !capture.quiet());
  capture.acknowledge(Phase::Stabilizing, origin + 9000);
  assert(capture.secondsLeft(origin + 9010) == 5);
  capture.observe(origin + 13999, finger);
  assert(capture.quiet());
  capture.observe(origin + 14000, finger);
  assert(capture.phase() == Phase::Collecting && !capture.quiet());
  assert(!capture.sampleDue(origin + 17000));
  const uint32_t begin = origin + 18000;
  capture.acknowledge(Phase::Collecting, begin);
  for (uint32_t offset = 0; offset < timing.collectionMs; offset += timing.intervalMs) {
    assert(capture.sampleDue(begin + offset));
    capture.sampled(begin + offset);
    assert(!capture.sampleDue(begin + offset + 1));
  }
  // Rede indisponível não interrompe a janela local e não produz ACK.
  capture.observe(begin + 30000, finger);
  assert(!capture.sampleDue(begin + 30000));
  assert(capture.captureElapsed() == 18000 && capture.duration() == 30000);
  assert(capture.phase() == Phase::Processing && !capture.quiet());
  capture.acknowledge(Phase::Processing, begin + 38000);
  assert(capture.phase() == Phase::Uploading);
  assert(!capture.release(begin + 100000, nobody));
  capture.acknowledge(Phase::Uploading, begin + 100100);
  assert(capture.phase() == Phase::Completed);
  assert(!capture.release(begin + 103000, finger));
  assert(capture.release(begin + 103000, nobody));
}

void failurePreservesPartialTiming() {
  Capture capture;
  waitForFinger(capture, 0);
  capture.acknowledge(Phase::Stabilizing, 3000);
  capture.observe(8000, finger);
  capture.acknowledge(Phase::Collecting, 8250);
  capture.observe(9000, nobody);
  assert(capture.phase() == Phase::Failed && capture.failure() == Failure::FingerRemoved);
  assert(capture.captureElapsed() == 8250 && capture.duration() == 750);
  assert(!capture.quiet() && !capture.sampleDue(9010));
  assert(!capture.release(13000, nobody));
  capture.confirmFailure(13500);
  assert(capture.release(15500, nobody));
}

void sensorFailureQualityAndTimeout() {
  Capture capture;
  capture.start(0, timing);
  capture.observe(50, {false, false, false, false});
  assert(capture.failure() == Failure::Sensor);
  capture.start(0, timing);
  capture.observe(50, {true, true, true, true});
  assert(capture.failure() == Failure::Quality);
  capture.start(0, timing);
  capture.observe(60000, nobody);
  assert(capture.failure() == Failure::FingerTimeout);
}

void missedIntervalRemainsMissing() {
  Capture capture;
  waitForFinger(capture, 0);
  capture.acknowledge(Phase::Stabilizing, 3000);
  capture.observe(8000, finger);
  capture.acknowledge(Phase::Collecting, 8100);
  capture.sampled(10010);
  assert(capture.sampleTime(10010) == 1910);
  assert(!capture.sampleDue(10011));
  assert(capture.sampleDue(10100));
}

void stalePresenceDoesNotStabilize() {
  Capture capture;
  capture.start(0, timing);
  capture.observe(50, nobody);
  capture.observe(450, nobody);
  capture.observe(700, finger);
  capture.observe(1700, {true, true, false, false});
  assert(capture.phase() == Phase::WaitingFinger);
  capture.observe(1800, finger);
  capture.observe(2799, finger);
  assert(capture.phase() == Phase::WaitingFinger);
  capture.observe(2800, finger);
  assert(capture.phase() == Phase::Stabilizing);
}
}

int main() {
  nominalCycleWithDelayedAcknowledgments();
  failurePreservesPartialTiming();
  sensorFailureQualityAndTimeout();
  missedIntervalRemainsMissing();
  stalePresenceDoesNotStabilize();
  puts("5 cenarios do controlador: janela/ACK/overflow, retirada, falhas, lacunas e presenca antiga.");
}
