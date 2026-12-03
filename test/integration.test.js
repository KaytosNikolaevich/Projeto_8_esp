const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Database = require("better-sqlite3");
const {
  DEVICE_ID, FIRMWARE, BOOT, deviceRoute, signals, snapshot, exampleSamples, sensorConfig, startSimulation,
  expect, newMeasurement, claim, patchStatus, startCapture, simulate,
} = require("../scripts/simulate");

async function environment(testContext) {
  const sim = await startSimulation();
  testContext.after(() => sim.stop());
  return sim;
}

function writeFixture(sim, sql, ...parameters) {
  const db = new Database(path.join(sim.directory, "glicsense.sqlite"), { fileMustExist: true });
  try {
    db.prepare(sql).run(...parameters);
  } finally {
    db.close();
  }
}

test("o simulador conclui na mesma medição, confirma replay e exporta somente com autorização", async (t) => {
  const sim = await environment(t);
  const { detail, final, collection, item } = await simulate(sim);
  assert.equal(detail.attempts.length, 1);
  assert.equal(detail.attempt.valid_count, 60);
  assert.equal(detail.attempt.discarded_count, 0);
  assert.equal(detail.attempt.duration_ms, 30_000);
  assert.equal(detail.statistics.length, 8);
  assert.equal(detail.statistics.find((stat) => stat.variavel === "led940_delta_mv").mediana, 293);
  assert.deepEqual(detail.diagnostics.map((entry) => entry.status_coleta), ["WAITING_FINGER", "COMPLETED"]);
  assert.equal(expect(await sim.request("operator", "GET", item.route), 200).length, 1);
  writeFixture(sim, "UPDATE measurement_attempts SET lease_expires_at = ? WHERE attempt_id = ?", "2000-01-01T00:00:00Z", detail.accepted_attempt_id);
  expect(await sim.request("device", "PUT", collection.route + "/result", final), 200);
  expect(await sim.request("device", "PUT", collection.route + "/result", { ...final, quality_flags: ["OTHER"] }), 409);
  expect(await sim.request("device", "PUT", collection.route + "/result", { ...final, reference_mg_dl: 500 }), 400);
  expect(await sim.request("device", "PUT", collection.route + "/result", { ...final, referenceMgDl: 500 }), 400);
  expect(await patchStatus(sim, collection, "UPLOADING", 40_000), 409);
  expect(await sim.request("operator", "POST", collection.route + "/retry"), 409);
  expect(await sim.request("none", "GET", "/api/export/measurements.csv"), 401);
  expect(await sim.request("device", "GET", "/api/export/measurements.csv"), 401);
  const summary = expect(await sim.request("operator", "GET", "/api/export/measurements.csv"), 200);
  assert.match(summary, /"SIM-001",1,1,94\.25/);
  assert.match(summary, /led940_delta_mv_mediana \[mV\]/);
  const sampleRoute = collection.route + "/samples.csv?attempt_id=" + detail.accepted_attempt_id;
  const csv = expect(await sim.request("operator", "GET", sampleRoute), 200);
  assert.equal(csv.trim().split("\r\n").length, 61);
  expect(await sim.request("device", "GET", sampleRoute), 401);
});

test("reserva atômica, credenciais separadas e cancelamento explícito da sessão ativa", async (t) => {
  const sim = await environment(t);
  const { session, measurement, route } = await newMeasurement(sim, "SIM-CLAIM");
  const body = { boot_id: BOOT, firmware_version: FIRMWARE };
  expect(await sim.request("none", "POST", deviceRoute + "/claim", body), 401);
  expect(await sim.request("operator", "POST", deviceRoute + "/claim", body), 401);
  expect(await sim.request("device", "POST", "/api/devices/OUTRO/claim", body), 403);
  expect(await sim.request("operator", "GET", "/api/summary", undefined, { Origin: "https://example.invalid" }), 403);
  expect(await sim.request("operator", "POST", route, { referenceMgDl: 100, device_id: DEVICE_ID }), 409);
  const claims = await Promise.all([
    sim.request("device", "POST", deviceRoute + "/claim", body),
    sim.request("device", "POST", deviceRoute + "/claim", { ...body, boot_id: "outro-boot" }),
  ]);
  assert.deepEqual(claims.map((entry) => entry.status).sort(), [200, 409]);
  const winner = claims.find((entry) => entry.status === 200).body;
  const collection = await claim(sim, winner.boot_id);
  assert.equal(collection.job.attempt_id, winner.attempt_id);
  const status = {
    ...collection.identity, status_coleta: "STABILIZING", elapsed_ms: 1200,
  };
  expect(await sim.request("device", "PATCH", collection.route + "/status", { ...status, session_id: session.id + 1 }), 409);
  expect(await sim.request("device", "PATCH", collection.route + "/status", { ...status, device_id: "OUTRO" }), 403);
  expect(await sim.request("device", "PATCH", collection.route + "/status", { ...status, attempt_id: "a-incorreta" }), 409);
  expect(await patchStatus(sim, collection, "COLLECTING", 9000), 409);
  expect(await patchStatus(sim, collection, "STABILIZING", 500), 409);
  expect(await sim.request("operator", "PATCH", "/api/sessions/" + session.id), 409);
  expect(await sim.request("device", "POST", collection.route + "/cancel"), 401);
  expect(await sim.request("operator", "POST", collection.route + "/cancel"), 200);
  expect(await sim.request("operator", "PATCH", "/api/sessions/" + session.id), 200);
  const detail = expect(await sim.request("operator", "GET", "/api/measurements/" + measurement.id), 200);
  assert.equal(detail.status_coleta, "CANCELLED");
  assert.equal(detail.attempts.length, 1);
  assert.equal(detail.attempts[0].failure_reason, "OPERATOR_CANCELLED");
});

test("telemetria fora de coleta, idempotência e offline sem alterar as medições", async (t) => {
  const sim = await environment(t);
  const body = { device_id: DEVICE_ID, ...snapshot("idle-1", { finger: false }) };
  expect(await sim.request("device", "POST", deviceRoute + "/telemetry", { ...body, device_id: "OUTRO" }), 403);
  const first = expect(await sim.request("device", "POST", deviceRoute + "/telemetry", body), 201);
  const repeated = expect(await sim.request("device", "POST", deviceRoute + "/telemetry", body), 200);
  assert.equal(first.received_at, repeated.received_at);
  assert.equal(repeated.duplicate, true);
  expect(await sim.request("device", "POST", deviceRoute + "/telemetry", { ...body, uptime_ms: 8 }), 409);
  const { event_id, ...originalContract } = body;
  expect(await sim.request("device", "POST", deviceRoute + "/telemetry", originalContract), 201);
  assert.equal(expect(await sim.request("operator", "GET", "/api/summary"), 200).measurements, 0);
  const status = expect(await sim.request("operator", "GET", deviceRoute + "/status"), 200);
  assert.equal(status.online, true);
  assert.equal(status.telemetry.measurement_id, null);
  writeFixture(sim, "UPDATE devices SET last_seen_at = ? WHERE device_id = ?", "2000-01-01T00:00:00Z", DEVICE_ID);
  const offline = expect(await sim.request("operator", "GET", deviceRoute + "/status"), 200);
  assert.equal(offline.online, false);
  assert.equal(offline.telemetry.saude_geral, "OK");
});

test("retirada precoce preserva amostras e diagnóstico e retry gera tentativa na mesma linha", async (t) => {
  const sim = await environment(t);
  await newMeasurement(sim, "SIM-RETIRADA");
  const collection = await claim(sim);
  const startAt = await startCapture(sim, collection);
  const samples = exampleSamples(collection.timing).slice(0, 2);
  expect(await sim.request("device", "POST", collection.route + "/samples", {
    ...collection.identity, batch_id: "partial", samples,
  }), 201);
  const failure = {
    failure_reason: "FINGER_REMOVED", capture_started_ms: startAt, duration_ms: 870, snapshot: snapshot("removed", { finger: false }),
  };
  expect(await patchStatus(sim, collection, "INVALID", startAt + 870, failure), 200);
  expect(await patchStatus(sim, collection, "INVALID", startAt + 870, failure), 200);
  const prior = expect(await sim.request("operator", "GET", collection.route), 200);
  assert.equal(prior.status_coleta, "INVALID");
  assert.equal(prior.samples.length, 2);
  assert.equal(prior.diagnostics.length, 1);
  assert.equal(prior.attempt.duration_ms, 870);
  expect(await sim.request("none", "POST", collection.route + "/retry"), 401);
  expect(await sim.request("operator", "POST", collection.route + "/retry"), 200);
  const retried = await claim(sim);
  assert.equal(retried.job.measurement_id, collection.job.measurement_id);
  assert.notEqual(retried.job.attempt_id, collection.job.attempt_id);
  const selected = expect(await sim.request("operator", "GET", collection.route + "?attempt_id=" + collection.job.attempt_id), 200);
  assert.deepEqual(selected.samples, prior.samples);
  assert.equal(selected.attempts.length, 2);
});

test("diagnósticos sintéticos de MAX, ADS, saturação e jitter não viram resultados aceitos", async (t) => {
  const sim = await environment(t);
  for (const [index, [components, data]] of [
    [{ max30105: "OFFLINE" }, {}], [{ ads1115: "OFFLINE" }, {}],
    [{ max30105: "ERRO_SATURADO" }, {}], [{ mcp6002_bpw: "ERRO_RUIDO_ALTO" }, { ...signals(), mcp_jitter_mv: 200 }],
  ].entries()) {
    await newMeasurement(sim, "SIM-FALHA-" + index);
    const collection = await claim(sim);
    const snap = snapshot("sensor-" + index, { health: "FALHA", components, data });
    expect(await patchStatus(sim, collection, "ERROR", 500, { failure_reason: "SENSOR_FAILURE", snapshot: snap }), 200);
    const detail = expect(await sim.request("operator", "GET", collection.route), 200);
    assert.equal(detail.quality_status, "INVALID");
    assert.equal(detail.accepted_attempt_id, null);
    assert.equal(detail.diagnostics[0].saude_geral, "FALHA");
    assert.equal(detail.diagnostics[0].dados.max_ir_bruto, data.max_ir_bruto ?? null);
    assert.equal(detail.diagnostics[0].dados.mcp_jitter_mv, data.mcp_jitter_mv ?? null);
  }
  const result = await simulate(sim, {
    participant: "SIM-LCD", finalDiagnostic: { health: "ALERTA", components: { lcd: "OFFLINE" } },
  });
  assert.equal(result.detail.quality_status, "WITH_WARNINGS");
});

test("reboot, expiração de lease e reconexão não reaproveitam tentativa ou participante", async (t) => {
  const sim = await environment(t);
  await newMeasurement(sim, "SIM-REINICIO");
  const original = await claim(sim);
  expect(await patchStatus(sim, original, "WAITING_FINGER", 3000), 200);
  const rebooted = { boot_id: "novo-boot", firmware_version: FIRMWARE };
  expect(await sim.request("device", "POST", deviceRoute + "/claim", rebooted), 409);
  writeFixture(sim, "UPDATE measurement_attempts SET lease_expires_at = ? WHERE attempt_id = ?", "2000-01-01T00:00:00Z", original.job.attempt_id);
  expect(await sim.request("device", "POST", deviceRoute + "/claim", rebooted), 204);
  const expired = expect(await sim.request("operator", "GET", original.route), 200);
  assert.equal(expired.failure_reason, "LEASE_EXPIRED");
  assert.equal(expired.attempts[0].status, "ERROR");
  expect(await patchStatus(sim, original, "STABILIZING", 4000), 409);
  expect(await sim.request("operator", "POST", original.route + "/retry"), 200);
  const retry = await claim(sim, rebooted.boot_id);
  assert.equal(retry.route, original.route);
  assert.notEqual(retry.job.attempt_id, original.job.attempt_id);
});

test("lotes validam bytes, índices, unidades e rollback; resultado insuficiente guarda evidência", async (t) => {
  const sim = await environment(t);
  await newMeasurement(sim, "SIM-AMOSTRAS");
  const collection = await claim(sim);
  const startAt = await startCapture(sim, collection);
  const { timing } = collection;
  const samples = exampleSamples(timing);
  const send = (batch_id, rows) => sim.request("device", "POST", collection.route + "/samples", {
    ...collection.identity, batch_id, samples: rows,
  });
  expect(await sim.request("device", "POST", collection.route + "/samples", "{quebrado"), 400);
  expect(await sim.request("device", "POST", collection.route + "/samples", "á".repeat(7000)), 413);
  expect(await send("duplicate-index", [samples[0], samples[0]]), 409);
  expect(await send("wrong-unit", [{ ...samples[0], dados: { ...samples[0].dados, mcp_base_v: 1652 } }]), 400);
  expect(await send("missing-field", [{ ...samples[0], dados: { mcp_base_v: 1.6 } }]), 400);
  expect(await send("batch-0", samples.slice(0, 2)), 201);
  expect(await send("batch-0", samples.slice(0, 2).reverse()), 200);
  expect(await send("batch-1", [samples[0]]), 200);
  expect(await send("batch-0", samples.slice(0, 1)), 409);
  expect(await send("new-content", [{ ...samples[0], t_ms: 20 }]), 409);
  expect(await send("time-reversal", [{ ...samples[2], t_ms: 100 }, samples[3]]), 409);
  expect(await send("invalid-sample", [{
    ...samples[2], amostra_valida: false, dados: {}, flags: ["NO_FRESH_SAMPLE"],
  }]), 201);
  expect(await patchStatus(sim, collection, "PROCESSING", startAt + 300), 409);
  expect(await patchStatus(sim, collection, "PROCESSING", startAt + timing.collection_ms), 200);
  expect(await patchStatus(sim, collection, "UPLOADING", startAt + timing.collection_ms + 50), 200);
  const final = {
    ...collection.identity, timing, firmware_version: FIRMWARE, capture_started_ms: startAt, duration_ms: timing.collection_ms,
    sample_count: 3, valid_count: 2, discarded_count: 1, sensor_config: sensorConfig, statistics: "server",
    diagnostico_final: snapshot("insufficient"),
  };
  const submit = (body) => sim.request("device", "PUT", collection.route + "/result", body);
  expect(await submit({ ...final, valid_count: 3 }), 409);
  const rejection = expect(await submit(final), 409);
  assert.equal(rejection.status_coleta, "INVALID");
  assert.deepEqual(expect(await submit(final), 409), rejection);
  const detail = expect(await sim.request("operator", "GET", collection.route), 200);
  assert.equal(detail.samples.length, 3);
  assert.equal(detail.samples[2].dados.max_red_bruto, null);
  assert.equal(detail.statistics.length, 0);
  assert.equal(detail.attempt_statistics[0].n_descartadas, 1);
});
