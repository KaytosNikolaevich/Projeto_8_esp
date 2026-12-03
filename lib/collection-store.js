const { randomUUID } = require("node:crypto");
const {
  VERSION, TIMING, OFFLINE_MS, ACTIVE, BUSY, TERMINAL_ERRORS, CHANNELS, DIAGNOSTICS, check, fingerprint,
} = require("./collection-contract");
const { summarizeSamples } = require("./statistics");

const busySql = BUSY.map((status) => `'${status}'`).join(", ");
const channelNames = Object.keys(CHANNELS);
const nextPhase = {
  WAITING_FINGER: "STABILIZING", STABILIZING: "COLLECTING", COLLECTING: "PROCESSING", PROCESSING: "UPLOADING",
};
const nowIso = () => new Date().toISOString();
const after = (now, milliseconds) => new Date(Date.parse(now) + milliseconds).toISOString();

function sampleFromRow(row) {
  return {
    sample_index: row.sample_index, t_ms: row.t_ms, amostra_valida: Boolean(row.amostra_valida),
    dados: Object.fromEntries(channelNames.map((key) => [key, row[key]])), flags: JSON.parse(row.flags),
  };
}

function diagnosticFromRow(row) {
  return { ...JSON.parse(row.payload_json), received_at: row.received_at };
}

function legacyData(json) {
  try {
    const value = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function attemptFromRow(row) {
  const { boot_id, status_hash, result_hash, timing_json, config_json, quality_flags, ...attempt } = row;
  return {
    ...attempt,
    timing: JSON.parse(timing_json),
    sensor_config: config_json ? JSON.parse(config_json) : null,
    quality_flags: quality_flags ? JSON.parse(quality_flags) : [],
  };
}

function createCollectionStore(db, config) {
  const { deviceId, deviceToken, source } = config;
  db.prepare("INSERT OR IGNORE INTO devices (device_id) VALUES (?)").run(deviceId);

  const measurementsQuery = `SELECT m.*, s.status AS session_status, p.participant_code
    FROM measurements m JOIN sessions s ON s.id = m.session_id JOIN patients p ON p.id = s.patient_id`;
  const sql = {
    measurement: db.prepare(`${measurementsQuery} WHERE m.id = ?`),
    session: db.prepare("SELECT status FROM sessions WHERE id = ?"),
    sessionList: db.prepare(`${measurementsQuery} WHERE m.session_id = ? ORDER BY m.id`),
    history: db.prepare(`${measurementsQuery} ORDER BY m.id DESC LIMIT ?`),
    insert: db.prepare(`INSERT INTO measurements
      (session_id, reference_mg_dl, raw_data, processed_data, device_id, status_coleta, updated_at)
      VALUES (@sessionId, @referenceMgDl, @rawData, @processedData, @device_id, @status, @now)`),
    busy: db.prepare(`SELECT id, status_coleta FROM measurements WHERE device_id = ? AND status_coleta IN (${busySql})`),
    sessionBusy: db.prepare(`SELECT id FROM measurements WHERE session_id = ? AND status_coleta IN (${busySql}) LIMIT 1`),
    attempt: db.prepare("SELECT * FROM measurement_attempts WHERE attempt_id = ?"),
    active: db.prepare("SELECT * FROM measurement_attempts WHERE device_id = ? AND ended_at IS NULL"),
    latest: db.prepare("SELECT * FROM measurement_attempts WHERE measurement_id = ? ORDER BY rowid DESC LIMIT 1"),
    allAttempts: db.prepare("SELECT * FROM measurement_attempts WHERE measurement_id = ? ORDER BY rowid DESC"),
    expired: db.prepare("SELECT * FROM measurement_attempts WHERE ended_at IS NULL AND lease_expires_at <= ?"),
    insertAttempt: db.prepare(`INSERT INTO measurement_attempts
      (attempt_id, measurement_id, device_id, boot_id, status, lease_expires_at, started_at, phase_started_at, firmware_version, timing_json)
      VALUES (@attempt_id, @measurement_id, @device_id, @boot_id, 'WAITING_FINGER', @lease, @now, @now, @firmware_version, @timing)`),
    changePhase: db.prepare(`UPDATE measurement_attempts SET status = @status_coleta, phase_started_at = @phaseAt,
      phase_started_ms = @phaseMs, elapsed_ms = @elapsed_ms, lease_expires_at = @lease, status_hash = @hash,
      collecting_ms = COALESCE(@collecting, collecting_ms), processing_ms = COALESCE(@processing, processing_ms)
      WHERE attempt_id = @attempt_id`),
    finishAttempt: db.prepare(`UPDATE measurement_attempts SET status = @status, ended_at = @now, elapsed_ms = @elapsed,
      capture_started_ms = @capture, duration_ms = @duration, valid_count = @valid, discarded_count = @discarded,
      config_json = @config, quality_flags = @flags, failure_reason = @reason, result_hash = @resultHash, status_hash = @statusHash
      WHERE attempt_id = @id`),
    measureState: db.prepare(`UPDATE measurements SET status_coleta = @status, updated_at = @now,
      started_at = COALESCE(@started, started_at), completed_at = @completed, quality_status = @quality,
      failure_reason = @reason, accepted_attempt_id = @accepted WHERE id = @id`),
    requeue: db.prepare(`UPDATE measurements SET status_coleta = 'PENDING', updated_at = ?, started_at = NULL,
      completed_at = NULL, quality_status = NULL, failure_reason = NULL WHERE id = ?`),
    sample: db.prepare("SELECT * FROM measurement_samples WHERE attempt_id = ? AND sample_index = ?"),
    samples: db.prepare("SELECT * FROM measurement_samples WHERE attempt_id = ? ORDER BY sample_index"),
    insertSample: db.prepare(`INSERT INTO measurement_samples
      (attempt_id, sample_index, t_ms, amostra_valida, flags, ${channelNames.join(", ")})
      VALUES (@attempt_id, @sample_index, @t_ms, @amostra_valida, @flags, @${channelNames.join(", @")})`),
    batch: db.prepare("SELECT payload_hash FROM measurement_sample_batches WHERE attempt_id = ? AND batch_id = ?"),
    insertBatch: db.prepare("INSERT INTO measurement_sample_batches (attempt_id, batch_id, payload_hash) VALUES (?, ?, ?)"),
    stats: db.prepare("SELECT * FROM measurement_statistics WHERE attempt_id = ? ORDER BY variavel"),
    insertStats: db.prepare(`INSERT INTO measurement_statistics
      (attempt_id, variavel, media, mediana, moda, resolucao_moda, desvio_padrao, minimo, maximo, n_validas, n_descartadas)
      VALUES (@attempt_id, @variavel, @media, @mediana, @moda, @resolucao_moda, @desvio_padrao, @minimo, @maximo, @n_validas, @n_descartadas)`),
    device: db.prepare("SELECT * FROM devices WHERE device_id = ?"),
    seen: db.prepare("UPDATE devices SET last_seen_at = ?, firmware_version = COALESCE(?, firmware_version) WHERE device_id = ?"),
    latestDiagnostic: db.prepare("SELECT * FROM diagnostics WHERE device_id = ? ORDER BY id DESC LIMIT 1"),
    attemptDiagnostics: db.prepare("SELECT * FROM diagnostics WHERE attempt_id = ? ORDER BY id ASC"),
    diagnostic: db.prepare("SELECT payload_hash, received_at FROM diagnostics WHERE device_id = ? AND event_id = ?"),
    insertDiagnostic: db.prepare(`INSERT INTO diagnostics (device_id, measurement_id, attempt_id, event_id, received_at, uptime_ms,
      modo, dedo_detectado, saude_geral, max30105, ads1115, mcp6002_bpw, mosfet_940, lcd, wifi_rssi, payload_json, payload_hash)
      VALUES (@device_id, @measurement_id, @attempt_id, @event_id, @now, @uptime_ms, @modo, @dedo, @saude_geral,
      @${DIAGNOSTICS.join(", @")}, @wifi_rssi, @payload, @hash)`),
  };

  function measurement(id) {
    const row = sql.measurement.get(id);
    check(row, 404, "Medição não encontrada.");
    return row;
  }

  function openSession(id) {
    const session = sql.session.get(id);
    check(session, 404, "Sessão não encontrada.");
    check(session.status === "open", 409, "A sessão está encerrada.");
  }

  function available(id) {
    check(id === deviceId && deviceToken, 409, "Dispositivo sem configuração para coleta.");
    check(!sql.busy.get(id), 409, "O dispositivo já tem uma medição pendente ou ativa.", "DEVICE_BUSY");
  }

  function setMeasurement(id, status, now, { started = null, completed = null, quality = null, reason = null, accepted = null } = {}) {
    sql.measureState.run({ id, status, now, started, completed, quality, reason, accepted });
  }

  function collectContext(pathId, body, owner) {
    check(body.device_id === owner, 403, "Credencial de outro dispositivo.");
    check(pathId === body.measurement_id, 409, "Medição do corpo diverge da rota.");
    const row = measurement(pathId);
    const attempt = sql.attempt.get(body.attempt_id);
    check(row.device_id === owner, 403, "Dispositivo não associado à medição.");
    check(row.session_id === body.session_id && attempt?.measurement_id === row.id &&
      attempt.device_id === owner && attempt.boot_id === body.boot_id, 409, "Sessão, tentativa ou inicialização divergente.");
    return { row, attempt };
  }

  function assertActive(row, attempt, now) {
    check(row.session_status === "open", 409, "A sessão está encerrada.");
    check(!attempt.ended_at && ACTIVE.includes(row.status_coleta) && attempt.status === row.status_coleta &&
      attempt.lease_expires_at > now, 409, "A tentativa não está mais ativa.", "ATTEMPT_INACTIVE");
  }

  function publishDiagnostic(body, now) {
    const hash = fingerprint(body);
    const prior = sql.diagnostic.get(body.device_id, body.event_id);
    if (prior) {
      check(prior.payload_hash === hash, 409, "Evento já registrado com outro conteúdo.");
      return { received_at: prior.received_at, duplicate: true };
    }
    sql.insertDiagnostic.run({
      ...body, ...body.diagnostico, now, hash, payload: JSON.stringify(body), dedo: Number(body.dedo_detectado),
    });
    sql.seen.run(now, body.firmware_version, body.device_id);
    return { received_at: now, duplicate: false };
  }

  function finishSnapshot(body, status, version, now, snap) {
    check(snap.modo !== "BANCADA", 409, "Teste de bancada indisponível em uma tentativa.");
    publishDiagnostic({
      device_id: body.device_id, session_id: body.session_id, measurement_id: body.measurement_id,
      attempt_id: body.attempt_id, boot_id: body.boot_id, firmware_version: version,
      status_coleta: status, elapsed_ms: body.elapsed_ms, ...snap,
    }, now);
  }

  function finish(row, attempt, now, samples, options) {
    const {
      status, elapsed = attempt.elapsed_ms, capture = null, duration = null,
      config: sensors = null, flags = [], reason = null, resultHash = null, statusHash = null, quality = "INVALID",
    } = options;
    const valid = samples.filter((sample) => sample.amostra_valida).length;
    sql.finishAttempt.run({
      status, now, elapsed, capture, duration, valid, discarded: samples.length - valid, id: attempt.attempt_id,
      config: sensors && JSON.stringify(sensors), flags: JSON.stringify(flags), reason, resultHash, statusHash,
    });
    if (samples.length) {
      for (const stats of summarizeSamples(samples)) sql.insertStats.run({ ...stats, attempt_id: attempt.attempt_id });
    }
    setMeasurement(row.id, status, now, {
      completed: now, quality, reason, accepted: status === "COMPLETED" ? attempt.attempt_id : null,
    });
  }

  function claimResponse(row, attempt) {
    return {
      contract_version: VERSION, device_id: row.device_id, session_id: row.session_id, measurement_id: row.id,
      attempt_id: attempt.attempt_id, boot_id: attempt.boot_id, status_coleta: attempt.status,
      lease_expires_at: attempt.lease_expires_at, elapsed_ms: attempt.elapsed_ms, timing: JSON.parse(attempt.timing_json),
    };
  }

  const expire = db.transaction((now) => {
    for (const attempt of sql.expired.all(now)) {
      const row = measurement(attempt.measurement_id);
      finish(row, attempt, now, sql.samples.all(attempt.attempt_id).map(sampleFromRow), {
        status: "ERROR", reason: "LEASE_EXPIRED",
      });
    }
  }).immediate;

  const createMeasurement = db.transaction((input) => {
    openSession(input.sessionId);
    if (input.device_id !== null) available(input.device_id);
    const status = input.device_id === null ? "LEGACY" : "PENDING";
    const { lastInsertRowid } = sql.insert.run({ ...input, status, now: nowIso() });
    return { id: Number(lastInsertRowid), sessionId: input.sessionId, device_id: input.device_id, status_coleta: status };
  }).immediate;

  const claim = db.transaction((owner, body) => {
    const now = nowIso();
    const active = sql.active.get(owner);
    if (active) {
      const row = measurement(active.measurement_id);
      assertActive(row, active, now);
      check(active.boot_id === body.boot_id && active.firmware_version === body.firmware_version,
        409, "Já existe tentativa de outra inicialização. Aguarde a expiração da reserva.", "DEVICE_BUSY");
      return claimResponse(row, active);
    }
    const pending = sql.busy.get(owner);
    if (!pending || pending.status_coleta !== "PENDING") return null;
    const row = measurement(pending.id);
    openSession(row.session_id);
    const attemptId = randomUUID();
    sql.insertAttempt.run({
      attempt_id: attemptId, measurement_id: row.id, device_id: owner, ...body,
      now, lease: after(now, TIMING.lease_ms), timing: JSON.stringify(TIMING),
    });
    setMeasurement(row.id, "WAITING_FINGER", now, { started: now });
    return claimResponse(row, sql.attempt.get(attemptId));
  }).immediate;

  const status = db.transaction((id, body, owner) => {
    const now = nowIso();
    const { row, attempt } = collectContext(id, body, owner);
    const hash = fingerprint(body);
    if (attempt.status_hash === hash && (!attempt.ended_at || attempt.status === body.status_coleta)) {
      return claimResponse(row, attempt);
    }
    assertActive(row, attempt, now);
    check(body.elapsed_ms >= attempt.elapsed_ms, 409, "O tempo da tentativa não pode retroceder.");

    if (TERMINAL_ERRORS.includes(body.status_coleta)) {
      if (body.capture_started_ms !== null) {
        check(attempt.collecting_ms !== null && body.capture_started_ms >= attempt.collecting_ms &&
          (attempt.processing_ms === null || body.capture_started_ms + body.duration_ms === attempt.processing_ms),
        409, "Tempos de captura divergentes.");
      }
      finishSnapshot(body, body.status_coleta, attempt.firmware_version, now, body.snapshot);
      finish(row, attempt, now, sql.samples.all(attempt.attempt_id).map(sampleFromRow), {
        status: body.status_coleta, elapsed: body.elapsed_ms, capture: body.capture_started_ms,
        duration: body.duration_ms, reason: body.failure_reason, statusHash: hash,
      });
    } else {
      const transition = attempt.status !== body.status_coleta;
      const timing = JSON.parse(attempt.timing_json);
      const minimum = { WAITING_FINGER: timing.finger_stable_ms, STABILIZING: timing.stabilization_ms, COLLECTING: timing.collection_ms };
      check(!transition || (nextPhase[attempt.status] === body.status_coleta &&
        body.elapsed_ms - attempt.phase_started_ms >= (minimum[attempt.status] ?? 0)),
      409, "Transição de coleta inválida ou antes do tempo configurado.");
      sql.changePhase.run({
        ...body, hash, phaseAt: transition ? now : attempt.phase_started_at,
        phaseMs: transition ? body.elapsed_ms : attempt.phase_started_ms,
        lease: after(now, timing.lease_ms),
        collecting: transition && body.status_coleta === "COLLECTING" ? body.elapsed_ms : null,
        processing: transition && body.status_coleta === "PROCESSING" ? body.elapsed_ms : null,
      });
      setMeasurement(row.id, body.status_coleta, now);
    }
    return claimResponse(row, sql.attempt.get(attempt.attempt_id));
  }).immediate;

  const telemetry = db.transaction((body, owner) => {
    const now = nowIso();
    check(body.device_id === owner, 403, "Identificação do dispositivo diverge da rota.");
    if (body.attempt_id) {
      const { row, attempt } = collectContext(body.measurement_id, body, owner);
      if (!sql.diagnostic.get(body.device_id, body.event_id)) {
        assertActive(row, attempt, now);
        check(body.status_coleta === attempt.status && body.elapsed_ms >= attempt.elapsed_ms &&
          (!body.firmware_version || body.firmware_version === attempt.firmware_version),
        409, "Estado ou versão da telemetria diverge da tentativa.");
      }
    }
    return publishDiagnostic(body, now);
  }).immediate;

  const addSamples = db.transaction((id, body, owner) => {
    const now = nowIso();
    const { row, attempt } = collectContext(id, body, owner);
    const hash = fingerprint(body.samples);
    const batch = sql.batch.get(body.attempt_id, body.batch_id);
    const ack = { attempt_id: body.attempt_id, batch_id: body.batch_id, sample_count: body.samples.length };
    if (batch) {
      check(batch.payload_hash === hash, 409, "Lote reenviado com outro conteúdo.");
      return { ...ack, duplicate: true };
    }
    const timing = JSON.parse(attempt.timing_json);
    const newSamples = body.samples.filter((sample) => {
      check(sample.t_ms < timing.collection_ms, 400, "Amostra fora da janela de captura.");
      const prior = sql.sample.get(body.attempt_id, sample.sample_index);
      if (!prior) return true;
      check(fingerprint(sampleFromRow(prior)) === fingerprint(sample), 409, "Índice já registrado com outro conteúdo.");
      return false;
    });
    if (!newSamples.length && attempt.ended_at) return { ...ack, duplicate: true };
    assertActive(row, attempt, now);
    check(["COLLECTING", "PROCESSING", "UPLOADING"].includes(attempt.status), 409, "A tentativa ainda não pode receber amostras.");
    for (const sample of newSamples) {
      sql.insertSample.run({
        ...sample, ...sample.dados, attempt_id: body.attempt_id, amostra_valida: Number(sample.amostra_valida),
        flags: JSON.stringify(sample.flags),
      });
    }
    const ordered = sql.samples.all(body.attempt_id);
    check(ordered.every((sample, index) => index === 0 || sample.t_ms > ordered[index - 1].t_ms),
      409, "O tempo das amostras deve aumentar com o índice.");
    sql.insertBatch.run(body.attempt_id, body.batch_id, hash);
    return { ...ack, duplicate: newSamples.length === 0 };
  }).immediate;

  const result = db.transaction((id, body, owner) => {
    const now = nowIso();
    const { row, attempt } = collectContext(id, body, owner);
    const hash = fingerprint(body);
    const ack = (status, reason = null) => ({
      contract_version: VERSION, device_id: owner, session_id: row.session_id, measurement_id: id,
      attempt_id: body.attempt_id, status_coleta: status, failure_reason: reason,
    });
    if (attempt.result_hash) {
      check(attempt.result_hash === hash, 409, "Resultado reenviado com outro conteúdo.");
      return ack(attempt.status, attempt.failure_reason);
    }
    assertActive(row, attempt, now);
    check(attempt.status === "UPLOADING", 409, "Resultado recebido fora da fase de envio.");
    check(attempt.firmware_version === body.firmware_version && attempt.timing_json === JSON.stringify(body.timing),
      409, "O firmware ou os tempos divergem da reserva.");
    const samples = sql.samples.all(attempt.attempt_id).map(sampleFromRow);
    const valid = samples.filter((sample) => sample.amostra_valida);
    check(body.sample_count === samples.length && body.valid_count === valid.length &&
      body.discarded_count === samples.length - valid.length, 409, "As contagens divergem das amostras persistidas.");
    check(samples.every((sample, index) => sample.sample_index === index), 409, "A sequência de índices está incompleta.");
    check(body.capture_started_ms >= attempt.collecting_ms &&
      body.capture_started_ms + body.duration_ms === attempt.processing_ms, 409, "Duração divergente dos tempos registrados.");

    const timing = body.timing;
    const minValid = Math.ceil(timing.collection_ms / timing.sample_interval_ms * 0.8);
    const windowSlack = 2 * timing.sample_interval_ms;
    const diag = body.diagnostico_final;
    const acceptable = valid.length >= minValid && valid[0].t_ms <= windowSlack &&
      valid.at(-1).t_ms >= timing.collection_ms - windowSlack &&
      body.duration_ms >= timing.collection_ms && body.duration_ms <= timing.collection_ms + 2000 &&
      ["OK", "ALERTA"].includes(diag.saude_geral) && diag.dedo_detectado && diag.modo === "ATIVO" &&
      diag.diagnostico.max30105 === "OK_LENDO" && diag.diagnostico.ads1115 === "OK" &&
      diag.diagnostico.mosfet_940 === "OK" && ["OK", "ALERTA_REF_FORA_1V65"].includes(diag.diagnostico.mcp6002_bpw);
    const status = acceptable ? "COMPLETED" : "INVALID";
    const quality = acceptable
      ? (valid.length !== samples.length || body.quality_flags.length || diag.saude_geral === "ALERTA" ? "WITH_WARNINGS" : "VALID")
      : "INVALID";
    const reason = acceptable ? null : "INSUFFICIENT_QUALITY";
    finishSnapshot({ ...body, elapsed_ms: attempt.elapsed_ms }, status, attempt.firmware_version, now, diag);
    finish(row, attempt, now, samples, {
      status, quality, reason, capture: body.capture_started_ms, duration: body.duration_ms,
      config: body.sensor_config, flags: body.quality_flags, resultHash: hash,
    });
    return ack(status, reason);
  }).immediate;

  const retry = db.transaction((id) => {
    const row = measurement(id);
    openSession(row.session_id);
    check(TERMINAL_ERRORS.includes(row.status_coleta), 409, "Somente medições com falha podem ser reagendadas.");
    available(row.device_id);
    sql.requeue.run(nowIso(), row.id);
    return { id: row.id, status_coleta: "PENDING" };
  }).immediate;

  const cancel = db.transaction((id) => {
    const row = measurement(id);
    check(BUSY.includes(row.status_coleta), 409, "A medição não está pendente ou ativa.");
    const now = nowIso();
    const active = sql.active.get(row.device_id);
    if (active?.measurement_id === row.id) {
      finish(row, active, now, sql.samples.all(active.attempt_id).map(sampleFromRow), {
        status: "CANCELLED", reason: "OPERATOR_CANCELLED",
      });
    } else {
      setMeasurement(row.id, "CANCELLED", now, { completed: now, reason: "OPERATOR_CANCELLED" });
    }
    return { id: row.id, status_coleta: "CANCELLED" };
  }).immediate;

  function mapMeasurement(row) {
    const raw = legacyData(row.raw_data);
    const processed = legacyData(row.processed_data);
    const attempt = row.status_coleta === "PENDING" ? null : sql.latest.get(row.id);
    const stats = row.accepted_attempt_id ? sql.stats.all(row.accepted_attempt_id) : [];
    return {
      id: row.id, sessionId: row.session_id, referenceMgDl: row.reference_mg_dl,
      optical: processed.optical, temperatureC: processed.temperatureC, force: processed.force,
      raw, processed, createdAt: row.created_at, updated_at: row.updated_at, started_at: row.started_at,
      completed_at: row.completed_at, participant_code: row.participant_code, session_status: row.session_status, source,
      device_id: row.device_id, status_coleta: row.status_coleta, accepted_attempt_id: row.accepted_attempt_id,
      quality_status: row.quality_status, failure_reason: row.failure_reason,
      attempt: attempt ? attemptFromRow(attempt) : null, statistics: stats,
    };
  }

  function detail(id, attemptId) {
    const row = mapMeasurement(measurement(id));
    const attempts = sql.allAttempts.all(id).map(attemptFromRow);
    const selected = attemptId ? attempts.find((entry) => entry.attempt_id === attemptId) : attempts[0];
    check(!attemptId || selected, 404, "Tentativa não encontrada nesta medição.");
    const key = selected?.attempt_id;
    return {
      ...row, attempts, selected_attempt_id: key ?? null,
      attempt_statistics: key ? sql.stats.all(key) : [],
      samples: key ? sql.samples.all(key).map(sampleFromRow) : [],
      diagnostics: key ? sql.attemptDiagnostics.all(key).map(diagnosticFromRow) : [],
    };
  }

  function deviceStatus(id) {
    const device = sql.device.get(id);
    check(device, 404, "Dispositivo não encontrado.");
    const diag = sql.latestDiagnostic.get(id);
    const active = sql.active.get(id);
    const now = Date.now();
    const status = active?.status;
    const timing = active && JSON.parse(active.timing_json);
    const quietMs = { STABILIZING: timing?.stabilization_ms, COLLECTING: timing?.collection_ms }[status];
    const acquiring = Boolean(quietMs && now - Date.parse(active.phase_started_at) < quietMs + 6000);
    return {
      ...device, enabled: id === deviceId && Boolean(deviceToken), source, offline_after_ms: OFFLINE_MS,
      online: Boolean(device.last_seen_at && now - Date.parse(device.last_seen_at) <= OFFLINE_MS),
      acquiring, occupied: Boolean(sql.busy.get(id)), telemetry: diag ? diagnosticFromRow(diag) : null,
    };
  }

  return {
    expire: () => expire(nowIso()), createMeasurement, claim, status, telemetry, addSamples, result, retry, cancel, detail,
    sessionBusy: (id) => Boolean(sql.sessionBusy.get(id)), deviceStatus,
    pending: (id) => sql.busy.get(id)?.status_coleta === "PENDING",
    listSession: (id) => sql.sessionList.all(id).map(mapMeasurement),
    history: (limit = 100) => sql.history.all(limit).map(mapMeasurement),
  };
}

module.exports = { createCollectionStore };
