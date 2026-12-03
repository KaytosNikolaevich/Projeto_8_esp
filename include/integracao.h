#pragma once

#include <math.h>
#include <stdint.h>
#include "capture.h"

namespace glicsense {

struct Signals {
  float ir = NAN;
  float red = NAN;
  float irEma = NAN;
  float redEma = NAN;
  float baseV = NAN;
  float jitterMv = NAN;
  float onV = NAN;
  float deltaMv = NAN;
};

struct Snapshot {
  Signals signals;
  const char* maxStatus;
  const char* adsStatus;
  const char* mcpStatus;
  const char* mosfetStatus;
  const char* lcdStatus;
  const char* health;
  bool finger;
  bool wifi;
  bool bench;
  int rssi;
  uint32_t uptimeMs;
};

void startIntegration();
bool integrationEnabled();
const Capture& capture();
bool networkBusy();
void observeCapture(uint32_t now, const FingerReading& reading, const Snapshot& snapshot);
void storeSample(uint32_t now, const Snapshot& snapshot, bool valid);
void serviceIntegration(uint32_t now, const Snapshot& snapshot);
void formatCollectionDisplay(uint32_t now, const Snapshot& snapshot, char* first, char* second);

}  // namespace glicsense
