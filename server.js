const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const Database = require("better-sqlite3");
const { migrate } = require("./database/migrate");
const { createCollectionStore } = require("./lib/collection-store");
const {
  BODY_LIMITS, HttpError, check, textField, parseClaim, parseTelemetry, parseStatus, parseBatch, parseResult,
} = require("./lib/collection-contract");
const { loadConfig, authorize, json, readBody, exportMeasurements, exportSamples } = require("./lib/http");
const { sheetSettings, createSheetTransport } = require("./lib/sheet-transport");
const { createSheetSync } = require("./lib/sheet-sync");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const DATA_DIRECTORY = process.env.DATA_DIRECTORY || path.join(__dirname, "data");
const config = loadConfig(process.env, HOST);
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
]);

fs.mkdirSync(DATA_DIRECTORY, { recursive: true });
const database = new Database(path.join(DATA_DIRECTORY, "glicsense.sqlite"));
database.pragma("foreign_keys = ON");
migrate(database, { allowLegacy: process.env.GLICSENSE_ALLOW_MIGRATION === "1", source: config.source });
database.pragma("journal_mode = WAL");
const collections = createCollectionStore(database, config);
const sheets = sheetSettings(process.env, config);
let sheetSync;
if (sheets.endpoint) {
  let state;
  try {
    state = new Database(path.join(DATA_DIRECTORY, "glicsense-sync.sqlite"));
    sheetSync = createSheetSync({ database, state, endpoint: sheets.endpoint, remote: createSheetTransport(sheets) });
  } catch {
    state?.close();
    sheets.error = "Confira o armazenamento local e o destino configurado para a planilha.";
  }
}

const statements = {
  findPatient: database.prepare("SELECT id, participant_code, age_range, sex FROM patients WHERE participant_code = ?"),
  insertPatient: database.prepare("INSERT INTO patients (participant_code, age_range, sex) VALUES (@participantCode, @ageRange, @sex)"),
  updatePatient: database.prepare("UPDATE patients SET age_range = @ageRange, sex = @sex WHERE id = @id"),
  createSession: database.prepare("INSERT INTO sessions (patient_id, notes) VALUES (@patientId, @notes)"),
  getSession: database.prepare(`
    SELECT s.id, s.patient_id AS patientId, p.participant_code AS participantCode,
      s.started_at AS startedAt, s.ended_at AS endedAt, s.status, s.notes
    FROM sessions s JOIN patients p ON p.id = s.patient_id WHERE s.id = ?
  `),
  listSessions: database.prepare(`
    SELECT s.id, p.participant_code AS participantCode, s.started_at AS startedAt,
      s.ended_at AS endedAt, s.status, s.notes, COUNT(m.id) AS measurementCount
    FROM sessions s JOIN patients p ON p.id = s.patient_id
    LEFT JOIN measurements m ON m.session_id = s.id
    GROUP BY s.id ORDER BY s.started_at DESC, s.id DESC LIMIT 100
  `),
  closeSession: database.prepare("UPDATE sessions SET status = 'closed', ended_at = datetime('now') WHERE id = ? AND status = 'open'"),
  counts: database.prepare(`
    SELECT (SELECT COUNT(*) FROM sessions) AS sessions,
      (SELECT COUNT(*) FROM patients) AS participants,
      (SELECT COUNT(*) FROM measurements) AS measurements
  `),
};

function validateSession(body) {
  const participantCode = typeof body.participantCode === "string" ? body.participantCode.trim() : "";
  const ageRange = body.ageRange === "" || body.ageRange == null ? null : body.ageRange;
  const sex = body.sex === "" || body.sex == null ? null : body.sex;
  const notes = typeof body.notes === "string" ? body.notes.trim() : "";
  const validAgeRanges = ["18–29", "30–39", "40–49", "50–59", "60+"];
  const validSexValues = ["F", "M", "other"];
  if (!participantCode || participantCode.length > 40 || !/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(participantCode)) {
    return "Informe um código de participante válido (até 40 letras, números, pontos, traços ou sublinhados).";
  }
  if (ageRange !== null && !validAgeRanges.includes(ageRange)) return "A faixa etária informada não é válida.";
  if (sex !== null && !validSexValues.includes(sex)) return "A opção de sexo biológico informada não é válida.";
  if (notes.length > 500) return "As observações devem ter no máximo 500 caracteres.";
  return null;
}

function validateMeasurement(body) {
  if (typeof body.referenceMgDl !== "number" || !Number.isFinite(body.referenceMgDl)) {
    return "A medição da glicose precisa ser um número válido.";
  }
  if (body.referenceMgDl < 20 || body.referenceMgDl > 600) return "A glicemia de referência deve estar entre 20 e 600 mg/dL.";
  for (const key of ["optical", "temperatureC", "force"]) {
    if (body[key] != null && body[key] !== "" && (typeof body[key] !== "number" || !Number.isFinite(body[key]))) {
      return `O campo ${key} precisa ser um número válido.`;
    }
  }
  if (body.temperatureC != null && body.temperatureC !== "" && (body.temperatureC < -20 || body.temperatureC > 100)) return "A temperatura deve estar entre -20 °C e 100 °C.";
  if (body.force != null && body.force !== "" && body.force < 0) return "A força não pode ser negativa.";
  return null;
}

const createSession = database.transaction((body) => {
  let patient = statements.findPatient.get(body.participantCode);
  if (patient) {
    statements.updatePatient.run({
      id: patient.id,
      ageRange: body.ageRange ?? patient.age_range,
      sex: body.sex ?? patient.sex,
    });
    patient = statements.findPatient.get(body.participantCode);
  } else {
    const result = statements.insertPatient.run({
      participantCode: body.participantCode,
      ageRange: body.ageRange,
      sex: body.sex,
    });
    patient = { id: Number(result.lastInsertRowid), participant_code: body.participantCode };
  }
  const result = statements.createSession.run({ patientId: patient.id, notes: body.notes || null });
  return statements.getSession.get(Number(result.lastInsertRowid));
}).immediate;

const closeSession = database.transaction((id) => {
  const session = statements.getSession.get(id);
  check(session, 404, "Sessão não encontrada.");
  check(!collections.sessionBusy(id), 409, "Conclua ou cancele as coletas da sessão antes de encerrá-la.");
  if (session.status === "open") statements.closeSession.run(id);
  return statements.getSession.get(id);
}).immediate;

function serveStatic(urlPath, response) {
  const file = STATIC_FILES.get(urlPath);
  if (!file) return false;
  const [filename, contentType] = file;
  fs.readFile(path.join(__dirname, filename), (error, data) => {
    if (error) {
      json(response, 500, { error: "Não foi possível carregar a interface." });
      return;
    }
    response.writeHead(200, {
      "Content-Type": contentType, "Cache-Control": "no-cache",
      "Content-Security-Policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    response.end(data);
  });
  return true;
}

function idFromPath(value) {
  const id = Number(value);
  check(Number.isSafeInteger(id) && id > 0, 404, "Identificador não encontrado.");
  return id;
}

async function handleDevice(request, response, pathname) {
  const { method } = request;
  const device = pathname.match(/^\/api\/devices\/([^/]+)\/(pending|claim|telemetry)$/);
  if (device && (device[2] === "pending" ? method === "GET" : method === "POST")) {
    authorize(request, config, "device");
    const owner = textField(device[1], "device_id");
    check(owner === config.deviceId, 403, "Credencial de outro dispositivo.");
    const action = device[2];
    const body = action === "pending" ? null : await readBody(request, BODY_LIMITS[action]);
    collections.expire();
    if (action === "pending") {
      json(response, 200, { pending: collections.pending(owner) });
      return true;
    }
    if (action === "claim") {
      const claim = collections.claim(owner, parseClaim(body));
      json(response, claim ? 200 : 204, claim || undefined);
    } else {
      const event = collections.telemetry(parseTelemetry(body), owner);
      json(response, event.duplicate ? 200 : 201, event);
    }
    return true;
  }

  const job = pathname.match(/^\/api\/measurements\/(\d+)\/(status|samples|result)$/);
  const methods = { status: "PATCH", samples: "POST", result: "PUT" };
  if (!job || method !== methods[job[2]]) return false;
  authorize(request, config, "device");
  const id = idFromPath(job[1]);
  const action = job[2];
  const body = await readBody(request, BODY_LIMITS[action]);
  collections.expire();
  if (action === "status") {
    json(response, 200, collections.status(id, parseStatus(body), config.deviceId));
  } else if (action === "samples") {
    const batch = collections.addSamples(id, parseBatch(body), config.deviceId);
    json(response, batch.duplicate ? 200 : 201, batch);
  } else {
    const result = collections.result(id, parseResult(body), config.deviceId);
    if (result.status_coleta === "COMPLETED") json(response, 200, result);
    else json(response, 409, { ...result, error: "As amostras ou o diagnóstico não atingiram os critérios de qualidade." });
  }
  return true;
}

async function handleOperator(request, response, url) {
  const { pathname } = url;
  const { method } = request;
  const required = pathname.endsWith(".csv") || pathname.endsWith("/retry") || pathname.endsWith("/cancel");
  authorize(request, config, "operator", required);
  collections.expire();

  if (method === "GET" && pathname === "/api/summary") return json(response, 200, statements.counts.get());
  if (method === "GET" && pathname === "/api/shared-history") {
    return json(response, 200, sheetSync?.view() ?? {
      configured: sheets.configured, enabled: false, error: sheets.error ?? null, records: [],
    });
  }
  if (method === "GET" && pathname === "/api/sessions") return json(response, 200, statements.listSessions.all());
  if (method === "POST" && pathname === "/api/sessions") {
    const body = await readBody(request);
    const error = validateSession(body);
    check(!error, 400, error);
    return json(response, 201, createSession(body));
  }

  const sessionPath = pathname.match(/^\/api\/sessions\/(\d+)(\/measurements)?$/);
  if (sessionPath) {
    const sessionId = idFromPath(sessionPath[1]);
    const session = statements.getSession.get(sessionId);
    check(session, 404, "Sessão não encontrada.");
    if (!sessionPath[2]) {
      if (method === "GET") return json(response, 200, session);
      if (method === "PATCH") return json(response, 200, closeSession(sessionId));
    } else {
      if (method === "GET") return json(response, 200, collections.listSession(sessionId));
      if (method === "POST") {
        check(session.status === "open", 409, "A sessão está encerrada.");
        const body = await readBody(request);
        const error = validateMeasurement(body);
        check(!error, 400, error);
        const raw = Object.fromEntries(["referenceMgDl", "optical", "temperatureC", "force"]
          .filter((key) => body[key] != null && body[key] !== "")
          .map((key) => [key, body[key]]));
        const processed = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, Number(value.toFixed(4))]));
        const saved = collections.createMeasurement({
          sessionId, device_id: body.device_id == null ? null : textField(body.device_id, "device_id"),
          referenceMgDl: processed.referenceMgDl, rawData: JSON.stringify(raw), processedData: JSON.stringify(processed),
        });
        return json(response, 201, saved);
      }
    }
  }

  if (method === "GET" && pathname === "/api/devices") {
    return json(response, 200, {
      devices: [collections.deviceStatus(config.deviceId)], source: config.source, operator_authenticated: Boolean(config.operatorToken),
    });
  }
  const deviceStatus = pathname.match(/^\/api\/devices\/([^/]+)\/status$/);
  if (method === "GET" && deviceStatus) {
    return json(response, 200, collections.deviceStatus(textField(deviceStatus[1], "device_id")));
  }
  if (method === "GET" && pathname === "/api/measurements") return json(response, 200, collections.history());
  const measure = pathname.match(/^\/api\/measurements\/(\d+)(?:\/(retry|cancel|samples\.csv))?$/);
  if (measure) {
    const id = idFromPath(measure[1]);
    const action = measure[2];
    const rawAttempt = url.searchParams.get("attempt_id");
    const attemptId = rawAttempt === null ? undefined : textField(rawAttempt, "attempt_id");
    if (method === "GET" && !action) return json(response, 200, collections.detail(id, attemptId));
    if (method === "GET" && action === "samples.csv") {
      check(attemptId, 400, "Informe attempt_id para exportar amostras.");
      return exportSamples(response, collections.detail(id, attemptId));
    }
    if (method === "POST" && (action === "retry" || action === "cancel")) {
      return json(response, 200, collections[action](id));
    }
  }
  if (method === "GET" && pathname === "/api/export/measurements.csv") {
    return exportMeasurements(response, collections.history(-1));
  }
  json(response, 404, { error: "Rota da API não encontrada." });
}

async function handle(request, response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  check(request.url?.startsWith("/") && !request.url.startsWith("//"), 400, "Endereço de requisição inválido.");
  const url = new URL(request.url, "http://glicsense.local");
  if (request.method === "GET" && serveStatic(url.pathname, response)) return;
  if (!url.pathname.startsWith("/api/")) return json(response, 404, { error: "Página não encontrada." });
  if (!(await handleDevice(request, response, url.pathname))) await handleOperator(request, response, url);
}

const server = http.createServer((request, response) => {
  handle(request, response).catch((error) => {
    if (response.headersSent) return response.destroy();
    if (error instanceof HttpError) {
      const headers = error.status === 401 ? { "WWW-Authenticate": 'Bearer realm="GlicSense"' } : {};
      return json(response, error.status, { error: error.message, code: error.code }, headers);
    }
    console.error("Falha inesperada no servidor.", error.code || error.name);
    json(response, 500, { error: "Erro interno do servidor." });
  });
});

server.listen(PORT, HOST, () => {
  const address = HOST.includes(":") ? `[${HOST}]` : HOST;
  console.log(`GlicSense disponível em http://${address}:${server.address().port}`);
  sheetSync?.start();
});

function shutdown() {
  server.close(async () => {
    await sheetSync?.close();
    database.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
