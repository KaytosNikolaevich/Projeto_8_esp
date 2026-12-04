const { randomUUID } = require("node:crypto");
const { CHANNELS } = require("./collection-contract");
const { FIELDS, MAX_BATCH, MAX_HISTORY, validRow, spreadsheetUrl } = require("./sheet-transport");

function utc(value) {
  if (!value) return null;
  const date = new Date(value.includes("T") ? value : value.replace(" ", "T") + "Z");
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function collectRows(database) {
  const readSessions = database.prepare(`SELECT s.id, p.participant_code, s.started_at, s.ended_at, s.status
    FROM sessions s JOIN patients p ON p.id = s.patient_id
    WHERE s.id > @session_floor OR s.id IN (SELECT session_id FROM measurements WHERE id > @measurement_floor)`);
  const readMeasurements = database.prepare(`SELECT m.id, m.session_id, p.participant_code, m.created_at, m.updated_at,
      m.status_coleta, m.reference_mg_dl, m.quality_status, a.duration_ms, a.valid_count,
      (SELECT json_group_object(variavel, mediana) FROM measurement_statistics
        WHERE attempt_id = m.accepted_attempt_id) AS medians
    FROM measurements m JOIN sessions s ON s.id = m.session_id JOIN patients p ON p.id = s.patient_id
    LEFT JOIN measurement_attempts a ON a.attempt_id = m.accepted_attempt_id WHERE m.id > @measurement_floor`);
  const channels = Object.keys(CHANNELS);
  return database.transaction((baseline) => {
    const { installation } = baseline;
    const label = "PC-" + installation.slice(0, 8);
    const sessionId = (id) => installation + "-s-" + id;
    const sessions = readSessions.all(baseline).map((entry) => ({
      id: sessionId(entry.id),
      fields: ["SESSAO", sessionId(entry.id), label, entry.participant_code, utc(entry.started_at),
        utc(entry.ended_at ?? entry.started_at), entry.status === "open" ? "ABERTA" : "ENCERRADA",
        null, null, null, null, ...channels.map(() => null)],
    }));
    const measurements = readMeasurements.all(baseline).map((entry) => {
      const medians = JSON.parse(entry.medians || "{}");
      return {
        id: installation + "-m-" + entry.id,
        fields: ["MEDICAO", sessionId(entry.session_id), label, entry.participant_code, utc(entry.created_at),
          utc(entry.updated_at ?? entry.created_at), entry.status_coleta, entry.reference_mg_dl, entry.quality_status,
          entry.valid_count, entry.duration_ms, ...channels.map((name) => medians[name] ?? null)],
      };
    });
    return [...sessions, ...measurements];
  });
}

function createSheetSync({ database, state, endpoint, remote }) {
  state.pragma("journal_mode = WAL");
  state.exec(`
    CREATE TABLE IF NOT EXISTS sheet_installation (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      installation TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      session_floor INTEGER NOT NULL,
      measurement_floor INTEGER NOT NULL,
      cache TEXT NOT NULL DEFAULT '[]',
      spreadsheet_url TEXT,
      last_pull TEXT
    );
    CREATE TABLE IF NOT EXISTS sheet_queue (
      id TEXT PRIMARY KEY,
      fields TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      sent_revision INTEGER NOT NULL DEFAULT 0
    );
  `);
  const installation = state.transaction(() => {
    const existing = state.prepare("SELECT * FROM sheet_installation WHERE id = 1").get();
    if (existing) return existing;
    const floors = database.prepare(`SELECT
      COALESCE((SELECT MAX(id) FROM sessions), 0) AS session_floor,
      COALESCE((SELECT MAX(id) FROM measurements), 0) AS measurement_floor`).get();
    const entry = { installation: randomUUID(), endpoint, ...floors };
    state.prepare(`INSERT INTO sheet_installation (id, installation, endpoint, session_floor, measurement_floor)
      VALUES (1, @installation, @endpoint, @session_floor, @measurement_floor)`).run(entry);
    return { ...entry, cache: "[]", last_pull: null };
  }).immediate();
  if (installation.endpoint !== endpoint) throw new Error("Esta base local já está vinculada ao outro destino da planilha.");

  const source = collectRows(database);
  const upsert = state.prepare(`INSERT INTO sheet_queue (id, fields) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET fields=excluded.fields, revision=sheet_queue.revision+1
    WHERE sheet_queue.fields <> excluded.fields`);
  const enqueue = state.transaction((rows) => {
    for (const { id, fields } of rows) upsert.run(id, JSON.stringify(fields));
  });
  const pending = state.prepare(`SELECT id, revision, fields FROM sheet_queue
    WHERE revision > sent_revision ORDER BY rowid LIMIT ?`);
  const pendingCount = state.prepare("SELECT COUNT(*) AS total FROM sheet_queue WHERE revision > sent_revision");
  const confirm = state.prepare(`UPDATE sheet_queue SET sent_revision=max(sent_revision, @revision)
    WHERE id=@id AND revision >= @revision`);
  const confirmBatch = state.transaction((rows) => {
    for (const [id, revision] of rows) confirm.run({ id, revision });
  });
  const cached = state.prepare("UPDATE sheet_installation SET cache = ?, spreadsheet_url = ?, last_pull = ? WHERE id = 1");

  let history = JSON.parse(installation.cache);
  let link = spreadsheetUrl(installation.spreadsheet_url);
  let lastPull = installation.last_pull;
  let nextPull = 0;
  let error = null;
  let misses = 0;
  let timer;
  let running;
  let closed = false;

  async function runOnce() {
    if (closed) return;
    if (running) return running;
    running = (async () => {
      try {
        // A coleta e o cadastro já estão confirmados no SQLite principal.
        enqueue(source(installation));
        const rows = pending.all(MAX_BATCH).map((item) => [item.id, item.revision, ...JSON.parse(item.fields)]);
        if (rows.length) {
          const result = await remote.push(rows);
          if (result.error) throw new Error(result.error);
          const expected = rows.map((row) => row.slice(0, 2));
          if (JSON.stringify(result.ack) !== JSON.stringify(expected)) throw new Error("A planilha não confirmou o lote completo.");
          confirmBatch(expected);
        }
        if (!rows.length && !error && Date.now() < nextPull) return;
        const result = await remote.pull();
        if (result.error) throw new Error(result.error);
        if (!Array.isArray(result.rows) || result.rows.length > MAX_HISTORY || result.rows.some((row) => !validRow(row))) {
          throw new Error("A planilha devolveu um histórico fora do formato esperado.");
        }
        const now = new Date().toISOString();
        link = spreadsheetUrl(result.spreadsheet_url);
        cached.run(JSON.stringify(result.rows), link, now);
        history = result.rows;
        lastPull = now;
        nextPull = Date.now() + 15_000;
        error = null;
        misses = 0;
      } catch (problem) {
        error = problem.code?.startsWith("SQLITE")
          ? "Falha ao guardar o estado local da sincronização."
          : problem.message || "A sincronização vai tentar novamente.";
        misses++;
      }
    })();
    try { await running; } finally { running = undefined; }
  }

  function start() {
    const tick = async () => {
      await runOnce();
      if (!closed) timer = setTimeout(tick, Math.min(60_000, 5000 * 2 ** Math.min(misses, 4)));
    };
    timer = setTimeout(tick, 0);
  }

  function view() {
    return {
      configured: true,
      enabled: true,
      pending: pendingCount.get().total,
      last_pull: lastPull,
      spreadsheet_url: link,
      error,
      records: history.map((row) => Object.fromEntries(FIELDS.map((name, index) => [name, row[index]]))),
    };
  }

  async function close() {
    closed = true;
    clearTimeout(timer);
    await running;
    state.close();
  }

  return { start, runOnce, view, close };
}

module.exports = { createSheetSync };
