#include "integracao.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>
#include "config.h"

namespace glicsense {
namespace {

constexpr uint16_t SAMPLE_CAPACITY = 128;
constexpr uint16_t BATCH_SIZE = 12;
constexpr uint32_t LEASE_HEARTBEAT_MS = 10000;
constexpr int RESPONSE_LIMIT = 4096;
constexpr uint8_t LCD_FLAG = 1;
constexpr uint8_t REFERENCE_FLAG = 2;

enum class Operation { None, Claim, Telemetry, Status, Batch, Result, Failure };

struct Exchange {
  String method;
  String path;
  String body;
  String response;
  int code = 0;
};

struct Pending {
  Operation type = Operation::None;
  Exchange exchange;
  Phase phase = Phase::Idle;
  uint16_t batchEnd = 0;
  uint32_t retryAt = 0;
  uint32_t backoff = 1000;
};

struct Sample {
  uint32_t time;
  Signals signals;
  bool valid;
  uint8_t warnings;
};

struct Reservation {
  uint64_t sessionId = 0;
  uint64_t measurementId = 0;
  char attemptId[65] = "";
};

QueueHandle_t requests = nullptr;
QueueHandle_t responses = nullptr;
Exchange workerExchange;
String apiBase;
String devicePath;
char bootId[22] = "";
bool enabled = false;
bool inFlight = false;
bool claimAttempted = false;
bool initialSnapshot = false;
bool terminalAcknowledged = false;
uint32_t lastClaimAt = 0;
uint32_t lastTelemetryAt = 0;
uint32_t lastStatusAt = 0;
uint32_t eventSequence = 0;
const char* lastHealth = "";

Capture run;
Reservation reservation;
Pending pending;
Phase remotePhase = Phase::Idle;
char priorAttempt[65] = "";
Sample samples[SAMPLE_CAPACITY];
uint16_t sampleCount = 0;
uint16_t sentCount = 0;
uint16_t validCount = 0;
uint8_t warnings = 0;
Snapshot captureEnd{};

const char* phaseName(Phase phase) {
  switch (phase) {
    case Phase::WaitingFinger: return "WAITING_FINGER";
    case Phase::Stabilizing: return "STABILIZING";
    case Phase::Collecting: return "COLLECTING";
    case Phase::Processing: return "PROCESSING";
    case Phase::Uploading: return "UPLOADING";
    case Phase::Completed: return "COMPLETED";
    default: return "";
  }
}

const char* failureReason(Failure failure) {
  switch (failure) {
    case Failure::FingerRemoved: return "FINGER_REMOVED";
    case Failure::FingerTimeout: return "FINGER_TIMEOUT";
    case Failure::Sensor: return "SENSOR_FAILURE";
    case Failure::Quality: return "QUALITY";
    case Failure::BufferFull: return "BUFFER_FULL";
    case Failure::Network: return "NETWORK_TIMEOUT";
    default: return "RESULT_REJECTED";
  }
}

void networkTask(void*) {
  uint8_t token = 1;
  for (;;) {
    xQueueReceive(requests, &token, portMAX_DELAY);
    workerExchange.code = -1;
    workerExchange.response = "";
    if (WiFi.status() == WL_CONNECTED) {
      WiFiClient client;
      HTTPClient http;
      http.setConnectTimeout(TIMEOUT_HTTP_MS);
      http.setTimeout(TIMEOUT_HTTP_MS);
      http.setReuse(false);
      if (http.begin(client, apiBase + workerExchange.path)) {
        http.addHeader("Content-Type", "application/json");
        http.addHeader("Authorization", String("Bearer ") + API_TOKEN);
        workerExchange.code = http.sendRequest(workerExchange.method.c_str(), workerExchange.body);
        if (http.getSize() > 0 && http.getSize() <= RESPONSE_LIMIT) workerExchange.response = http.getString();
        http.end();
      }
    }
    xQueueSend(responses, &token, portMAX_DELAY);
  }
}

void beginRequest(Operation type, const char* method, const String& path, JsonDocument& body, uint32_t now) {
  pending = Pending{};
  pending.type = type;
  pending.exchange.method = method;
  pending.exchange.path = path;
  pending.retryAt = now;
  body["contract_version"] = 1;
  serializeJson(body, pending.exchange.body);
}

void sendPending() {
  workerExchange.method = pending.exchange.method;
  workerExchange.path = pending.exchange.path;
  workerExchange.body = pending.exchange.body;
  const uint8_t token = 1;
  inFlight = xQueueSend(requests, &token, 0) == pdTRUE;
}

String measurementPath(const char* suffix) {
  char path[96];
  snprintf(path, sizeof(path), "/api/measurements/%llu/%s", static_cast<unsigned long long>(reservation.measurementId), suffix);
  return String(path);
}

void setIdentity(JsonDocument& body) {
  body["device_id"] = DEVICE_ID;
  body["boot_id"] = bootId;
  body["session_id"] = reservation.sessionId;
  body["measurement_id"] = reservation.measurementId;
  body["attempt_id"] = reservation.attemptId;
}

void numberOrNull(JsonObject object, const char* name, float value) {
  if (isfinite(value)) object[name] = value;
  else object[name] = nullptr;
}

void setSignals(JsonObject out, const Signals& values) {
  numberOrNull(out, "max_ir_bruto", values.ir);
  numberOrNull(out, "max_red_bruto", values.red);
  numberOrNull(out, "max_ir_filtrado", values.irEma);
  numberOrNull(out, "max_red_filtrado", values.redEma);
  numberOrNull(out, "mcp_base_v", values.baseV);
  numberOrNull(out, "mcp_jitter_mv", values.jitterMv);
  numberOrNull(out, "led940_on_v", values.onV);
  numberOrNull(out, "led940_delta_mv", values.deltaMv);
}

void setSnapshot(JsonObject out, const Snapshot& snapshot) {
  char eventId[36];
  snprintf(eventId, sizeof(eventId), "%s-%lu", bootId, static_cast<unsigned long>(++eventSequence));
  out["event_id"] = eventId;
  out["uptime_ms"] = snapshot.uptimeMs;
  out["modo"] = snapshot.bench ? "BANCADA" : (snapshot.finger ? "ATIVO" : "STANDBY");
  out["dedo_detectado"] = snapshot.finger;
  out["saude_geral"] = snapshot.health;
  setSignals(out["dados"].to<JsonObject>(), snapshot.signals);
  JsonObject diag = out["diagnostico"].to<JsonObject>();
  diag["max30105"] = snapshot.maxStatus;
  diag["ads1115"] = snapshot.adsStatus;
  diag["mcp6002_bpw"] = snapshot.mcpStatus;
  diag["mosfet_940"] = snapshot.mosfetStatus;
  diag["lcd"] = snapshot.lcdStatus;
  if (snapshot.wifi && snapshot.rssi >= -127 && snapshot.rssi <= 0) diag["wifi_rssi"] = snapshot.rssi;
  else diag["wifi_rssi"] = nullptr;
}

void setTiming(JsonObject out, const Timing& timing) {
  out["finger_stable_ms"] = timing.fingerStableMs;
  out["stabilization_ms"] = timing.stabilizationMs;
  out["collection_ms"] = timing.collectionMs;
  out["sample_interval_ms"] = timing.intervalMs;
  out["wait_finger_ms"] = timing.waitFingerMs;
  out["lease_ms"] = timing.leaseMs;
}

void setSensorConfig(JsonObject config) {
  config["ema_optical_alpha"] = EMA_ALPHA_OPTICO;
  config["ema_base_alpha"] = EMA_ALPHA_TENSAO;
  config["median_cycles"] = AMOSTRAS_MEDIANA;
  config["finger_enter_ir"] = MAX_IR_LIMIAR_ENTRADA;
  config["finger_exit_ir"] = MAX_IR_LIMIAR_SAIDA;
  config["max_saturation_count"] = MAX_VALOR_SATURACAO;
  config["max_sample_rate_hz"] = 100;
  config["ads_sample_rate_sps"] = 860;
  config["max_led_standby"] = MAX_LED_STANDBY;
  config["max_led_active"] = MAX_LED_ATIVO;
  config["mcp_jitter_limit_mv"] = MCP_JITTER_MAX_V * 1000;
  config["led_off_settle_ms"] = LED_OFF_MS;
  config["led_on_settle_ms"] = LED_ON_MS;
}

void setWarnings(JsonArray flags, uint8_t mask) {
  if (mask & LCD_FLAG) flags.add("LCD_OFFLINE");
  if (mask & REFERENCE_FLAG) flags.add("MCP_REFERENCE_ALERT");
}

bool matchesReservation(JsonDocument& body) {
  return body["session_id"].as<uint64_t>() == reservation.sessionId &&
    body["measurement_id"].as<uint64_t>() == reservation.measurementId &&
    strcmp(body["device_id"] | "", DEVICE_ID) == 0 &&
    strcmp(body["attempt_id"] | "", reservation.attemptId) == 0;
}

void acceptClaim(JsonDocument& body, uint32_t now) {
  const char* attempt = body["attempt_id"] | "";
  if (body["contract_version"].as<int>() != 1 || strcmp(body["device_id"] | "", DEVICE_ID) != 0 ||
      strcmp(body["boot_id"] | "", bootId) != 0 || strcmp(body["status_coleta"] | "", "WAITING_FINGER") != 0 ||
      !*attempt || strlen(attempt) >= sizeof(reservation.attemptId) || strcmp(attempt, priorAttempt) == 0) return;
  const uint64_t sessionId = body["session_id"].as<uint64_t>();
  const uint64_t measurementId = body["measurement_id"].as<uint64_t>();
  JsonObject values = body["timing"].as<JsonObject>();
  const Timing timing = {
    values["finger_stable_ms"] | 0U, values["stabilization_ms"] | 0U, values["collection_ms"] | 0U,
    values["sample_interval_ms"] | 0U, values["wait_finger_ms"] | 0U, values["lease_ms"] | 0U,
  };
  if (!sessionId || !measurementId || !timing.fingerStableMs || !timing.stabilizationMs ||
      timing.stabilizationMs > 30000 || !timing.collectionMs || timing.collectionMs > 60000 ||
      timing.intervalMs < INTERVALO_DIAGNOSTICO_MS || timing.intervalMs > timing.collectionMs ||
      timing.waitFingerMs < timing.fingerStableMs || timing.waitFingerMs > 180000 ||
      timing.leaseMs < timing.collectionMs + 15000 || timing.leaseMs > 300000) return;
  reservation.sessionId = sessionId;
  reservation.measurementId = measurementId;
  strlcpy(reservation.attemptId, attempt, sizeof(reservation.attemptId));
  run.start(now, timing);
  initialSnapshot = true;
  terminalAcknowledged = false;
  remotePhase = Phase::WaitingFinger;
  lastStatusAt = now;
  sampleCount = sentCount = validCount = 0;
  warnings = 0;
  captureEnd = Snapshot{};
}

void endUnconfirmed(uint32_t now, Failure reason) {
  run.fail(now, reason);
  run.confirmFailure(now);
  terminalAcknowledged = true;
}

void receiveResponse(uint32_t now, const Snapshot& snapshot) {
  uint8_t token;
  if (xQueueReceive(responses, &token, 0) != pdTRUE) return;
  inFlight = false;
  const int code = workerExchange.code;
  JsonDocument response;
  const bool parsed = !workerExchange.response.isEmpty() && !deserializeJson(response, workerExchange.response);
  bool success = code >= 200 && code < 300;
  if ((pending.type == Operation::Result || pending.type == Operation::Status ||
      pending.type == Operation::Failure) && success) {
    success = parsed && matchesReservation(response);
  }
  if (pending.type == Operation::Result && success) {
    success = strcmp(response["status_coleta"] | "", "COMPLETED") == 0;
  }
  if (pending.type == Operation::Status && success) {
    success = strcmp(response["status_coleta"] | "", phaseName(pending.phase)) == 0;
  }
  if (pending.type == Operation::Batch && success) {
    const String batchId = String("batch-") + sentCount;
    success = parsed && strcmp(response["attempt_id"] | "", reservation.attemptId) == 0 &&
      strcmp(response["batch_id"] | "", batchId.c_str()) == 0 &&
      response["sample_count"].as<unsigned>() == static_cast<unsigned>(pending.batchEnd - sentCount);
  }

  if (success) {
    switch (pending.type) {
      case Operation::Claim:
        if (code == 200 && parsed) acceptClaim(response, now);
        break;
      case Operation::Telemetry:
        initialSnapshot = false;
        break;
      case Operation::Status:
        remotePhase = pending.phase;
        lastStatusAt = now;
        if (remotePhase != Phase::Uploading) run.acknowledge(remotePhase, now);
        break;
      case Operation::Batch:
        sentCount = pending.batchEnd;
        break;
      case Operation::Result:
        run.acknowledge(Phase::Uploading, now);
        break;
      case Operation::Failure:
        run.confirmFailure(now);
        terminalAcknowledged = true;
        break;
      default: break;
    }
    pending = Pending{};
    return;
  }
  if (code < 0 || code >= 500 || code == 429 || (code >= 200 && code < 300)) {
    pending.retryAt = now + pending.backoff;
    if (pending.backoff < 8000) pending.backoff *= 2;
    return;
  }

  Serial.printf(">>> [API] Requisicao recusada (HTTP %d)\n", code);
  if (run.phase() != Phase::Idle) {
    const bool ended = parsed && (strcmp(response["code"] | "", "ATTEMPT_INACTIVE") == 0 ||
      (matchesReservation(response) && strcmp(response["status_coleta"] | "", "INVALID") == 0));
    if (ended || code == 401 || code == 403 || pending.type == Operation::Failure) {
      endUnconfirmed(now, Failure::ResultRejected);
    } else {
      if (run.phase() != Phase::Failed) captureEnd = snapshot;
      run.fail(now, Failure::ResultRejected);
      if (pending.type == Operation::Batch) sentCount = sampleCount;
    }
  }
  pending = Pending{};
}

void prepareTelemetry(uint32_t now, const Snapshot& snapshot, bool associated) {
  JsonDocument body;
  if (associated) {
    setIdentity(body);
    body["status_coleta"] = phaseName(remotePhase);
    body["elapsed_ms"] = run.elapsed(now);
  } else {
    body["device_id"] = DEVICE_ID;
    body["boot_id"] = bootId;
  }
  body["firmware_version"] = FIRMWARE_VERSION;
  setSnapshot(body.as<JsonObject>(), snapshot);
  beginRequest(Operation::Telemetry, "POST", devicePath + "/telemetry", body, now);
  lastTelemetryAt = now;
  lastHealth = snapshot.health;
}

void prepareStatus(uint32_t now, Phase phase) {
  JsonDocument body;
  setIdentity(body);
  body["status_coleta"] = phaseName(phase);
  body["elapsed_ms"] = phase == remotePhase ? run.elapsed(now) : run.phaseElapsed();
  beginRequest(Operation::Status, "PATCH", measurementPath("status"), body, now);
  pending.phase = phase;
}

void prepareBatch(uint32_t now) {
  JsonDocument body;
  setIdentity(body);
  body["batch_id"] = String("batch-") + sentCount;
  const uint16_t end = sentCount + BATCH_SIZE < sampleCount ? sentCount + BATCH_SIZE : sampleCount;
  JsonArray rows = body["samples"].to<JsonArray>();
  for (uint16_t index = sentCount; index < end; ++index) {
    const Sample& sample = samples[index];
    JsonObject row = rows.add<JsonObject>();
    row["sample_index"] = index;
    row["t_ms"] = sample.time;
    row["amostra_valida"] = sample.valid;
    setSignals(row["dados"].to<JsonObject>(), sample.valid ? sample.signals : Signals{});
    JsonArray flags = row["flags"].to<JsonArray>();
    setWarnings(flags, sample.warnings);
    if (!sample.valid) flags.add("NO_FRESH_SAMPLE");
  }
  beginRequest(Operation::Batch, "POST", measurementPath("samples"), body, now);
  pending.batchEnd = end;
  Serial.printf(">>> [API] Lote com %u amostras, %u bytes, minimo de heap livre %lu B\n",
    static_cast<unsigned>(end - sentCount), static_cast<unsigned>(pending.exchange.body.length()),
    static_cast<unsigned long>(ESP.getMinFreeHeap()));
}

void prepareResult(uint32_t now) {
  JsonDocument body;
  setIdentity(body);
  body["firmware_version"] = FIRMWARE_VERSION;
  body["capture_started_ms"] = run.captureElapsed();
  body["duration_ms"] = run.duration();
  body["sample_count"] = sampleCount;
  body["valid_count"] = validCount;
  body["discarded_count"] = sampleCount - validCount;
  body["statistics"] = "server";
  setWarnings(body["quality_flags"].to<JsonArray>(), warnings);
  setTiming(body["timing"].to<JsonObject>(), run.timing());
  setSensorConfig(body["sensor_config"].to<JsonObject>());
  setSnapshot(body["diagnostico_final"].to<JsonObject>(), captureEnd);
  beginRequest(Operation::Result, "PUT", measurementPath("result"), body, now);
}

void prepareFailure(uint32_t now) {
  JsonDocument body;
  setIdentity(body);
  const Failure failure = run.failure();
  body["status_coleta"] = failure == Failure::FingerRemoved || failure == Failure::Quality ||
    failure == Failure::BufferFull ? "INVALID" : "ERROR";
  body["elapsed_ms"] = run.elapsed(now);
  body["failure_reason"] = failureReason(failure);
  if (run.captureStarted()) {
    body["capture_started_ms"] = run.captureElapsed();
    body["duration_ms"] = run.duration();
  }
  setSnapshot(body["snapshot"].to<JsonObject>(), captureEnd);
  beginRequest(Operation::Failure, "PATCH", measurementPath("status"), body, now);
}

void prepareNext(uint32_t now, const Snapshot& snapshot) {
  const Phase phase = run.phase();
  const bool heartbeat = now - lastTelemetryAt >= INTERVALO_TELEMETRIA_MS || strcmp(lastHealth, snapshot.health) != 0;
  if (phase == Phase::Idle || phase == Phase::Completed || terminalAcknowledged) {
    if (heartbeat) prepareTelemetry(now, snapshot, false);
    else if (phase == Phase::Idle && !snapshot.bench && (!claimAttempted || now - lastClaimAt >= INTERVALO_CONSULTA_MS)) {
      JsonDocument body;
      body["boot_id"] = bootId;
      body["firmware_version"] = FIRMWARE_VERSION;
      beginRequest(Operation::Claim, "POST", devicePath + "/claim", body, now);
      claimAttempted = true;
      lastClaimAt = now;
    }
  } else if (initialSnapshot) {
    prepareTelemetry(now, snapshot, true);
  } else if (phase == Phase::Failed) {
    if (sentCount < sampleCount) prepareBatch(now);
    else prepareFailure(now);
  } else if (phase != remotePhase || now - lastStatusAt >= LEASE_HEARTBEAT_MS) {
    prepareStatus(now, phase);
  } else if (phase == Phase::Uploading) {
    if (sentCount < sampleCount) prepareBatch(now);
    else prepareResult(now);
  } else if (heartbeat) {
    prepareTelemetry(now, snapshot, true);
  }
}

}  // namespace

void startIntegration() {
  if (!HABILITAR_ENVIO_API) return;
  apiBase = API_BASE_URL;
  if (!HABILITAR_WIFI || !*WIFI_SSID || strlen(API_TOKEN) < 24 || !apiBase.startsWith("http://")) {
    Serial.println(">>> [API] Configure Wi-Fi, URL LAN e credencial de dispositivo.");
    return;
  }
  if (apiBase.endsWith("/")) apiBase.remove(apiBase.length() - 1);
  snprintf(bootId, sizeof(bootId), "b%08lx%08lx", static_cast<unsigned long>(esp_random()), static_cast<unsigned long>(esp_random()));
  devicePath = String("/api/devices/") + DEVICE_ID;
  requests = xQueueCreate(1, sizeof(uint8_t));
  responses = xQueueCreate(1, sizeof(uint8_t));
  enabled = requests && responses &&
    xTaskCreatePinnedToCore(networkTask, "glicsense-http", 8192, nullptr, 1, nullptr, 0) == pdPASS;
  if (!enabled) {
    if (requests) vQueueDelete(requests);
    if (responses) vQueueDelete(responses);
    Serial.println(">>> [API] Nao foi possivel iniciar a tarefa de rede.");
  }
}

bool integrationEnabled() { return enabled; }
const Capture& capture() { return run; }
bool networkBusy() { return inFlight; }

void observeCapture(uint32_t now, const FingerReading& reading, const Snapshot& snapshot) {
  const Phase before = run.phase();
  run.observe(now, reading);
  if (run.phase() == Phase::Failed && before != Phase::Failed) captureEnd = snapshot;
  if (run.phase() == Phase::Processing && before == Phase::Collecting && !sampleCount) captureEnd = snapshot;
  if (run.release(now, reading)) {
    strlcpy(priorAttempt, reservation.attemptId, sizeof(priorAttempt));
    reservation = Reservation{};
    terminalAcknowledged = false;
  }
}

void storeSample(uint32_t now, const Snapshot& snapshot, bool valid) {
  if (!run.sampleDue(now)) return;
  captureEnd = snapshot;
  if (sampleCount == SAMPLE_CAPACITY) {
    run.fail(now, Failure::BufferFull);
    return;
  }
  uint8_t flags = 0;
  if (strcmp(snapshot.lcdStatus, "OFFLINE") == 0) flags |= LCD_FLAG;
  if (strncmp(snapshot.mcpStatus, "ALERTA", 6) == 0) flags |= REFERENCE_FLAG;
  warnings |= flags;
  samples[sampleCount++] = { run.sampleTime(now), snapshot.signals, valid, flags };
  if (valid) ++validCount;
  run.sampled(now);
}

void serviceIntegration(uint32_t now, const Snapshot& snapshot) {
  if (!enabled) return;
  if (inFlight) receiveResponse(now, snapshot);
  if (inFlight || run.quiet()) return;
  const Phase phase = run.phase();
  if (!terminalAcknowledged && phase != Phase::Idle && phase != Phase::Completed) {
    const uint32_t maxWait = pending.type == Operation::Result ? run.timing().leaseMs * 2 : run.timing().leaseMs;
    if (now - lastStatusAt >= maxWait) {
      endUnconfirmed(now, Failure::Network);
      pending = Pending{};
    }
  }
  if (!snapshot.wifi) return;
  if (snapshot.bench && pending.type == Operation::Claim) pending = Pending{};
  if (pending.type == Operation::None) prepareNext(now, snapshot);
  if (pending.type != Operation::None && static_cast<int32_t>(now - pending.retryAt) >= 0) sendPending();
}

void formatCollectionDisplay(uint32_t now, const Snapshot& snapshot, char* first, char* second) {
  const Phase phase = run.phase();
  if (!snapshot.wifi && phase != Phase::Completed && !run.quiet()) {
    snprintf(first, 17, "SEM CONEXAO");
    snprintf(second, 17, "Reconectando...");
    return;
  }
  if (phase == Phase::Stabilizing || phase == Phase::Collecting) {
    snprintf(first, 17, "%s", phase == Phase::Stabilizing ? "ESTABILIZANDO" : "COLETANDO...");
    snprintf(second, 17, "Restante: %02lus", static_cast<unsigned long>(run.secondsLeft(now)));
    return;
  }
  const char* title = "";
  const char* subtitle = "";
  switch (phase) {
    case Phase::Idle:
      title = "NOVO PACIENTE"; subtitle = "Cadastre glicose"; break;
    case Phase::WaitingFinger:
      title = run.needsRemoval() ? "RETIRE O DEDO" : "POSICIONE DEDO"; subtitle = "Aguardando..."; break;
    case Phase::Processing:
      title = "PROCESSANDO"; subtitle = "Aguarde..."; break;
    case Phase::Uploading:
      title = "ENVIANDO DADOS"; subtitle = "Aguarde..."; break;
    case Phase::Completed:
      title = "COLETA CONCLUIDA"; subtitle = "Retire o dedo"; break;
    case Phase::Failed:
      if (run.failure() == Failure::FingerRemoved) title = "DEDO REMOVIDO";
      else if (run.failure() == Failure::Sensor) title = "ERRO NO SENSOR";
      else if (run.failure() == Failure::Network) title = "SEM CONEXAO";
      else title = "ERRO NA COLETA";
      subtitle = run.failure() == Failure::Sensor ? "Verifique cabo" : "Tente novamente";
      break;
    default: break;
  }
  snprintf(first, 17, "%s", title);
  snprintf(second, 17, "%s", subtitle);
}

}  // namespace glicsense
