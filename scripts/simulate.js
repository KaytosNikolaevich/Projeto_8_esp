const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEVICE_ID = "ESP32-SIMULADO-01";
const FIRMWARE = "simulator-1.0";
const BOOT = "sim-boot-001";
const deviceRoute = `/api/devices/${DEVICE_ID}`;

const sensorConfig = {
  ema_optical_alpha: 0.25, ema_base_alpha: 0.20, median_cycles: 5, finger_enter_ir: 25000,
  finger_exit_ir: 45000, max_saturation_count: 260000, max_sample_rate_hz: 100, ads_sample_rate_sps: 860,
  max_led_standby: 20, max_led_active: 63, mcp_jitter_limit_mv: 150, led_off_settle_ms: 6, led_on_settle_ms: 7,
};

function signals(index = 0) {
  return {
    max_ir_bruto: 124580 + (index % 3) * 2, max_red_bruto: 109320 + (index % 7),
    max_ir_filtrado: 124110.4 + index / 30, max_red_filtrado: 108950.2 + index / 20,
    mcp_base_v: 1.652, mcp_jitter_mv: 4.2, led940_on_v: 1.945, led940_delta_mv: 293.0,
  };
}

function snapshot(eventId, options = {}) {
  const { finger = true, health = "OK", components = {}, data = signals(), uptime = 48_210 } = options;
  return {
    event_id: eventId, uptime_ms: uptime, modo: finger ? "ATIVO" : "STANDBY", dedo_detectado: finger,
    saude_geral: health, dados: data,
    diagnostico: {
      max30105: finger ? "OK_LENDO" : "STANDBY_SEM_DEDO",
      ads1115: "OK", mcp6002_bpw: "OK", mosfet_940: finger ? "OK" : "STANDBY", lcd: "OK", wifi_rssi: -58,
      ...components,
    },
  };
}

function exampleSamples(timing) {
  const size = Math.floor(timing.collection_ms / timing.sample_interval_ms);
  return Array.from({ length: size }, (_, index) => ({
    sample_index: index, t_ms: index * timing.sample_interval_ms,
    amostra_valida: true, dados: signals(index), flags: [],
  }));
}

async function startSimulation() {
  const parent = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, "glicsense-synthetic-"));
  const tokens = {
    operator: randomBytes(24).toString("hex"),
    device: randomBytes(24).toString("hex"),
  };
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: "0", DATA_DIRECTORY: directory, GLICSENSE_SIMULATION: "1",
      GLICSENSE_DEVICE_ID: DEVICE_ID, GLICSENSE_DEVICE_TOKEN: tokens.device, GLICSENSE_OPERATOR_TOKEN: tokens.operator,
    },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const done = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  async function stop() {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await done;
    const actual = fs.realpathSync(directory);
    if (path.dirname(actual) !== parent || !path.basename(actual).startsWith("glicsense-synthetic-")) {
      throw new Error("Diretório de simulação inesperado.");
    }
    fs.rmSync(actual, { recursive: true });
  }
  try {
    const childUrl = new Promise((resolve, reject) => {
      let output = "";
      let errorOutput = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => { errorOutput += chunk; });
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
        const url = /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0];
        if (url) resolve(url);
      });
      done.then(() => reject(new Error("Servidor sintético encerrado antes de iniciar. " + errorOutput)));
    });
    let timeout;
    const baseUrl = await Promise.race([childUrl, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Servidor sintético não iniciou a tempo.")), 10_000);
    })]).finally(() => clearTimeout(timeout));

    async function request(role, method, route, body, extraHeaders = {}) {
      const response = await fetch(baseUrl + route, {
        method, headers: {
          ...(tokens[role] ? { Authorization: "Bearer " + tokens[role] } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...extraHeaders,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
      });
      const type = response.headers.get("content-type") ?? "";
      const result = response.status === 204 ? null : type.includes("application/json") ? await response.json() : await response.text();
      return { status: response.status, body: result };
    }
    return { baseUrl, directory, tokens, stop, request };
  } catch (error) {
    await stop();
    throw error;
  }
}

function expect(response, status) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
}

async function newMeasurement(sim, code, referenceMgDl = 94.25) {
  const session = expect(await sim.request("operator", "POST", "/api/sessions", { participantCode: code }), 201);
  const route = `/api/sessions/${session.id}/measurements`;
  const measurement = expect(await sim.request("operator", "POST", route, { referenceMgDl, device_id: DEVICE_ID }), 201);
  assert.equal(measurement.status_coleta, "PENDING");
  return { session, measurement, route };
}

async function claim(sim, boot = BOOT) {
  const job = expect(await sim.request("device", "POST", deviceRoute + "/claim", {
    contract_version: 1, boot_id: boot, firmware_version: FIRMWARE,
  }), 200);
  const { timing, contract_version, status_coleta, lease_expires_at, elapsed_ms, ...identity } = job;
  return { identity, timing, job, route: `/api/measurements/${job.measurement_id}` };
}

function patchStatus(sim, collection, status, elapsed, extra = {}) {
  return sim.request("device", "PATCH", collection.route + "/status", {
    ...collection.identity, status_coleta: status, elapsed_ms: elapsed, ...extra,
  });
}

async function startCapture(sim, collection) {
  const { timing } = collection;
  const stableAt = timing.finger_stable_ms + 100;
  const startAt = stableAt + timing.stabilization_ms;
  expect(await patchStatus(sim, collection, "STABILIZING", stableAt), 200);
  expect(await patchStatus(sim, collection, "COLLECTING", startAt), 200);
  return startAt;
}

async function simulate(sim, { participant = "SIM-001", finalDiagnostic = {} } = {}) {
  expect(await sim.request("device", "POST", deviceRoute + "/claim", { boot_id: BOOT, firmware_version: FIRMWARE }), 204);
  expect(await sim.request("device", "POST", deviceRoute + "/telemetry", {
    device_id: DEVICE_ID, boot_id: BOOT, firmware_version: FIRMWARE, ...snapshot(participant + "-idle", { finger: false }),
  }), 201);
  const item = await newMeasurement(sim, participant);
  const collection = await claim(sim);
  assert.equal((await claim(sim)).job.attempt_id, collection.job.attempt_id);
  assert.equal(collection.job.measurement_id, item.measurement.id);
  expect(await sim.request("device", "POST", deviceRoute + "/telemetry", {
    ...collection.identity, firmware_version: FIRMWARE, status_coleta: "WAITING_FINGER", elapsed_ms: 0,
    ...snapshot(participant + "-start", { finger: false }),
  }), 201);
  const captureAt = await startCapture(sim, collection);
  const duration = collection.timing.collection_ms;
  expect(await patchStatus(sim, collection, "PROCESSING", captureAt + duration), 200);
  expect(await patchStatus(sim, collection, "UPLOADING", captureAt + duration + 30), 200);
  const samples = exampleSamples(collection.timing);
  for (let start = 0; start < samples.length; start += 12) {
    const body = { ...collection.identity, batch_id: "batch-" + start, samples: samples.slice(start, start + 12) };
    expect(await sim.request("device", "POST", collection.route + "/samples", body), 201);
    if (!start) expect(await sim.request("device", "POST", collection.route + "/samples", body), 200);
  }
  const final = {
    ...collection.identity, firmware_version: FIRMWARE, capture_started_ms: captureAt, duration_ms: duration,
    timing: collection.timing, sample_count: samples.length, valid_count: samples.length, discarded_count: 0,
    sensor_config: sensorConfig, quality_flags: [], statistics: "server",
    diagnostico_final: snapshot(participant + "-final", finalDiagnostic),
  };
  const sent = expect(await sim.request("device", "PUT", collection.route + "/result", final), 200);
  // Simula a perda da confirmação para o cliente: descarta o ACK e envia os mesmos bytes lógicos.
  const retried = expect(await sim.request("device", "PUT", collection.route + "/result", final), 200);
  assert.deepEqual(retried, sent);
  const detail = expect(await sim.request("operator", "GET", collection.route), 200);
  assert.equal(retried.status_coleta, "COMPLETED");
  assert.equal(detail.id, item.measurement.id);
  assert.equal(detail.referenceMgDl, 94.25);
  assert.equal(detail.samples.length, samples.length);
  assert.equal(detail.source, "synthetic");
  return { detail, final, collection, item };
}

async function main() {
  console.log("Simulação com dados sintéticos, SQLite temporário e API loopback.");
  const sim = await startSimulation();
  try {
    const { detail } = await simulate(sim);
    const suffix = `?attempt_id=${detail.accepted_attempt_id}`;
    const summary = expect(await sim.request("operator", "GET", "/api/export/measurements.csv"), 200);
    const samples = expect(await sim.request("operator", "GET", `/api/measurements/${detail.id}/samples.csv${suffix}`), 200);
    assert.match(summary, /"synthetic"/);
    assert.equal(samples.trim().split("\r\n").length - 1, detail.samples.length);
    console.log(JSON.stringify({
      source: detail.source, session_id: detail.sessionId, measurement_id: detail.id,
      status_coleta: detail.status_coleta, reference_mg_dl: detail.referenceMgDl,
      attempts: detail.attempts.length, samples: detail.samples.length,
      stats_channels: detail.statistics.length, diagnostics: detail.diagnostics.length, csv: true, duplicate_ack: true,
    }));
  } finally {
    await sim.stop();
  }
}

if (require.main === module) main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = {
  DEVICE_ID, FIRMWARE, BOOT, deviceRoute, sensorConfig, signals, snapshot, exampleSamples, startSimulation,
  expect, newMeasurement, claim, patchStatus, startCapture, simulate,
};
