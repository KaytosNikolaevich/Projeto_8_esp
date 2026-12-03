const { createHash, randomUUID } = require("node:crypto");

const VERSION = 1;
const BODY_LIMITS = Object.freeze({ standard: 16_384, claim: 4096, status: 8192, samples: 12_288, telemetry: 8192, result: 8192 });
const TIMING = Object.freeze({
  finger_stable_ms: 1000,
  stabilization_ms: 5000,
  collection_ms: 30_000,
  sample_interval_ms: 500,
  wait_finger_ms: 60_000,
  lease_ms: 90_000,
});
const OFFLINE_MS = 15_000;
const MAX_SAMPLES = 256;
const MAX_BATCH_SAMPLES = 16;
const MAX_ELAPSED_MS = 15 * 60_000;
const CHANNELS = Object.freeze({
  max_ir_bruto: [0, 262_143, true, "contagem"],
  max_red_bruto: [0, 262_143, true, "contagem"],
  max_ir_filtrado: [0, 262_143, false, "contagem"],
  max_red_filtrado: [0, 262_143, false, "contagem"],
  mcp_base_v: [-4.096, 4.096, false, "V"],
  mcp_jitter_mv: [0, 8192, false, "mV"],
  led940_on_v: [-4.096, 4.096, false, "V"],
  led940_delta_mv: [-8192, 8192, false, "mV"],
});
const DIAGNOSTICS = ["max30105", "ads1115", "mcp6002_bpw", "mosfet_940", "lcd"];
const ACTIVE = ["WAITING_FINGER", "STABILIZING", "COLLECTING", "PROCESSING", "UPLOADING"];
const BUSY = ["PENDING", ...ACTIVE];
const TERMINAL_ERRORS = ["ERROR", "INVALID"];
const DEVICE_FAILURES = [
  "FINGER_REMOVED", "FINGER_TIMEOUT", "SENSOR_FAILURE", "QUALITY",
  "BUFFER_FULL", "RESULT_REJECTED", "NETWORK_TIMEOUT",
];
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,47}$/;
const FLAG = /^[A-Z][A-Z0-9_]{0,47}$/;
const IDENTITY = ["device_id", "session_id", "measurement_id", "attempt_id", "boot_id"];

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function check(condition, status, message, code) {
  if (!condition) throw new HttpError(status, message, code);
}

function fields(value, allowed) {
  check(value !== null && typeof value === "object" && !Array.isArray(value), 400, "Informe um objeto JSON.");
  check(Object.keys(value).every((key) => allowed.includes(key)), 400, "O JSON contém campo não permitido.");
}

function payload(value, allowed) {
  fields(value, [...allowed, "contract_version"]);
  check(value.contract_version === undefined || value.contract_version === VERSION, 400, "Versão do contrato não suportada.");
}

function valueIn(value, allowed, key) {
  check(allowed.includes(value), 400, `Valor inválido para ${key}.`);
  return value;
}

function textField(value, key, pattern = ID) {
  check(typeof value === "string" && pattern.test(value), 400, `Valor inválido para ${key}.`);
  return value;
}

function numberField(value, key, min, max, integer = true) {
  check(Number.isFinite(value) && (!integer || Number.isSafeInteger(value)) && value >= min && value <= max,
    400, `Valor fora do intervalo ou unidade inválida para ${key}.`);
  return value;
}

function boolField(value, key) {
  check(typeof value === "boolean", 400, `Valor inválido para ${key}.`);
  return value;
}

function flags(value = []) {
  check(Array.isArray(value) && value.length <= 8, 400, "Informe até oito flags.");
  return [...new Set(value.map((flag) => textField(flag, "flags", FLAG)))].sort();
}

function channels(value, requireAll = false) {
  fields(value, Object.keys(CHANNELS));
  return Object.fromEntries(Object.entries(CHANNELS).map(([key, [min, max, integer]]) => {
    if (value[key] == null && !requireAll) return [key, null];
    return [key, numberField(value[key], key, min, max, integer)];
  }));
}

function identity(value) {
  return {
    device_id: textField(value.device_id, "device_id"),
    session_id: numberField(value.session_id, "session_id", 1, Number.MAX_SAFE_INTEGER),
    measurement_id: numberField(value.measurement_id, "measurement_id", 1, Number.MAX_SAFE_INTEGER),
    attempt_id: textField(value.attempt_id, "attempt_id"),
    boot_id: textField(value.boot_id, "boot_id"),
  };
}

function parseClaim(value) {
  payload(value, ["boot_id", "firmware_version"]);
  return {
    boot_id: textField(value.boot_id, "boot_id"),
    firmware_version: textField(value.firmware_version, "firmware_version", VERSION_ID),
  };
}

function snapshot(value) {
  fields(value, ["event_id", "uptime_ms", "modo", "dedo_detectado", "saude_geral", "dados", "diagnostico"]);
  fields(value.diagnostico, [...DIAGNOSTICS, "wifi_rssi"]);
  const components = Object.fromEntries(DIAGNOSTICS.map((key) => [
    key, value.diagnostico[key] == null ? "DESCONHECIDO" : textField(value.diagnostico[key], key, FLAG),
  ]));
  return {
    event_id: textField(value.event_id, "event_id"),
    uptime_ms: numberField(value.uptime_ms, "uptime_ms", 0, 0xFFFFFFFF),
    modo: valueIn(value.modo, ["ATIVO", "STANDBY", "BANCADA"], "modo"),
    dedo_detectado: boolField(value.dedo_detectado, "dedo_detectado"),
    saude_geral: valueIn(value.saude_geral, ["OK", "ALERTA", "FALHA", "DESCONHECIDO"], "saude_geral"),
    dados: channels(value.dados),
    diagnostico: {
      ...components,
      wifi_rssi: value.diagnostico.wifi_rssi == null ? null : numberField(value.diagnostico.wifi_rssi, "wifi_rssi", -127, 0),
    },
  };
}

function parseTelemetry(value) {
  payload(value, [...IDENTITY, "firmware_version", "event_id", "uptime_ms", "modo",
    "dedo_detectado", "saude_geral", "dados", "diagnostico", "status_coleta", "elapsed_ms"]);
  const associated = ["session_id", "measurement_id", "attempt_id"].some((key) => value[key] != null);
  const ids = associated ? identity(value) : {
    device_id: textField(value.device_id, "device_id"), session_id: null, measurement_id: null, attempt_id: null,
    boot_id: value.boot_id == null ? null : textField(value.boot_id, "boot_id"),
  };
  check(associated || (value.status_coleta == null && value.elapsed_ms == null),
    400, "Status e progresso exigem associação com uma tentativa.");
  check(!associated || value.modo !== "BANCADA", 409, "O teste de bancada não pode ser associado a uma coleta.");
  return {
    ...ids,
    firmware_version: value.firmware_version == null ? null : textField(value.firmware_version, "firmware_version", VERSION_ID),
    status_coleta: associated ? valueIn(value.status_coleta, ACTIVE, "status_coleta") : null,
    elapsed_ms: associated ? numberField(value.elapsed_ms, "elapsed_ms", 0, MAX_ELAPSED_MS) : null,
    ...snapshot({
      event_id: associated ? value.event_id : value.event_id ?? randomUUID(),
      uptime_ms: value.uptime_ms, modo: value.modo, dedo_detectado: value.dedo_detectado, saude_geral: value.saude_geral,
      dados: value.dados, diagnostico: value.diagnostico,
    }),
  };
}

function parseStatus(value) {
  payload(value, [...IDENTITY, "status_coleta", "elapsed_ms", "failure_reason", "capture_started_ms", "duration_ms", "snapshot"]);
  const status = valueIn(value.status_coleta, [...ACTIVE, ...TERMINAL_ERRORS], "status_coleta");
  const error = TERMINAL_ERRORS.includes(status);
  check(error || [value.failure_reason, value.capture_started_ms, value.duration_ms, value.snapshot].every((part) => part == null),
    400, "Detalhes de falha são aceitos em ERROR ou INVALID.");
  const elapsed = numberField(value.elapsed_ms, "elapsed_ms", 0, MAX_ELAPSED_MS);
  const hasCapture = value.capture_started_ms != null || value.duration_ms != null;
  const captureStart = hasCapture ? numberField(value.capture_started_ms, "capture_started_ms", 0, elapsed) : null;
  return {
    ...identity(value), status_coleta: status, elapsed_ms: elapsed,
    failure_reason: error ? valueIn(value.failure_reason, DEVICE_FAILURES, "failure_reason") : null,
    capture_started_ms: captureStart,
    duration_ms: hasCapture ? numberField(value.duration_ms, "duration_ms", 0, elapsed - captureStart) : null,
    snapshot: error ? snapshot(value.snapshot) : null,
  };
}

function parseBatch(value) {
  payload(value, [...IDENTITY, "batch_id", "samples"]);
  check(Array.isArray(value.samples) && value.samples.length > 0 && value.samples.length <= MAX_BATCH_SAMPLES,
    400, `Informe de 1 a ${MAX_BATCH_SAMPLES} amostras.`);
  const samples = value.samples.map((sample) => {
    fields(sample, ["sample_index", "t_ms", "amostra_valida", "dados", "flags"]);
    const valid = boolField(sample.amostra_valida, "amostra_valida");
    const data = channels(sample.dados, valid);
    const sampleFlags = flags(sample.flags);
    check(valid || (Object.values(data).every((channel) => channel === null) && sampleFlags.length > 0),
      400, "Amostras inválidas exigem canais nulos e flags.");
    return {
      sample_index: numberField(sample.sample_index, "sample_index", 0, MAX_SAMPLES - 1),
      t_ms: numberField(sample.t_ms, "t_ms", 0, MAX_ELAPSED_MS),
      amostra_valida: valid, dados: data, flags: sampleFlags,
    };
  }).sort((a, b) => a.sample_index - b.sample_index);
  check(new Set(samples.map((sample) => sample.sample_index)).size === samples.length, 409, "Índice repetido no lote.");
  return { ...identity(value), batch_id: textField(value.batch_id, "batch_id"), samples };
}

const SENSOR_CONFIG = {
  ema_optical_alpha: [0, 1, false], ema_base_alpha: [0, 1, false], median_cycles: [1, 32],
  finger_enter_ir: [0, 262_143], finger_exit_ir: [0, 262_143], max_saturation_count: [0, 262_143],
  max_sample_rate_hz: [1, 3200], ads_sample_rate_sps: [1, 860],
  max_led_standby: [0, 255], max_led_active: [0, 255],
  mcp_jitter_limit_mv: [0, 8192, false], led_off_settle_ms: [0, 100], led_on_settle_ms: [0, 100],
};

function parseResult(value) {
  payload(value, [...IDENTITY, "firmware_version", "capture_started_ms", "duration_ms", "timing", "sample_count",
    "valid_count", "discarded_count", "sensor_config", "quality_flags", "diagnostico_final", "statistics"]);
  fields(value.timing, Object.keys(TIMING));
  fields(value.sensor_config, Object.keys(SENSOR_CONFIG));
  return {
    ...identity(value),
    firmware_version: textField(value.firmware_version, "firmware_version", VERSION_ID),
    capture_started_ms: numberField(value.capture_started_ms, "capture_started_ms", 0, MAX_ELAPSED_MS),
    duration_ms: numberField(value.duration_ms, "duration_ms", 1, MAX_ELAPSED_MS),
    timing: Object.fromEntries(Object.keys(TIMING).map((key) => [key, numberField(value.timing[key], key, 1, MAX_ELAPSED_MS)])),
    sample_count: numberField(value.sample_count, "sample_count", 0, MAX_SAMPLES),
    valid_count: numberField(value.valid_count, "valid_count", 0, MAX_SAMPLES),
    discarded_count: numberField(value.discarded_count, "discarded_count", 0, MAX_SAMPLES),
    sensor_config: Object.fromEntries(Object.entries(SENSOR_CONFIG).map(([key, limits]) => [
      key, numberField(value.sensor_config[key], key, ...limits),
    ])),
    quality_flags: flags(value.quality_flags),
    diagnostico_final: snapshot(value.diagnostico_final),
    statistics: valueIn(value.statistics, ["server"], "statistics"),
  };
}

function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

module.exports = {
  VERSION, BODY_LIMITS, TIMING, OFFLINE_MS, CHANNELS, DIAGNOSTICS, ACTIVE, BUSY, TERMINAL_ERRORS, ID,
  HttpError, check, payload, textField, parseClaim, parseTelemetry, parseStatus, parseBatch, parseResult, fingerprint,
};
