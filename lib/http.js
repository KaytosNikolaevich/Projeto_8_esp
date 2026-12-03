const { timingSafeEqual } = require("node:crypto");
const { BODY_LIMITS, CHANNELS, HttpError, check, textField } = require("./collection-contract");

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const TOKEN = /^[A-Za-z0-9_-]{24,128}$/;

function loadConfig(env, host) {
  const deviceId = textField(env.GLICSENSE_DEVICE_ID ?? "ESP32-PPG-PCB-01", "GLICSENSE_DEVICE_ID");
  const deviceToken = env.GLICSENSE_DEVICE_TOKEN || null;
  const operatorToken = env.GLICSENSE_OPERATOR_TOKEN || null;
  for (const token of [deviceToken, operatorToken]) {
    if (token && !TOKEN.test(token)) throw new Error("As credenciais devem ter de 24 a 128 caracteres alfanuméricos, _ ou -.");
  }
  if (operatorToken && deviceToken === operatorToken) throw new Error("Configure credenciais distintas para operador e dispositivo.");
  if (!LOOPBACK.has(host) && (!deviceToken || !operatorToken)) {
    throw new Error("Configure GLICSENSE_DEVICE_TOKEN e GLICSENSE_OPERATOR_TOKEN para acesso fora do loopback.");
  }
  const source = env.GLICSENSE_SIMULATION === "1" ? "synthetic" : "experimental";
  if (source === "synthetic" && (!env.DATA_DIRECTORY || !LOOPBACK.has(host))) {
    throw new Error("Simulação requer DATA_DIRECTORY isolado e um endereço de loopback.");
  }
  return { deviceId, deviceToken, operatorToken, source };
}

function originAllowed(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  return origin === `http://${request.headers.host}` || origin === `https://${request.headers.host}`;
}

function hasToken(request, secret) {
  if (!secret) return false;
  const parsed = /^Bearer ([A-Za-z0-9_-]{24,128})$/i.exec(request.headers.authorization ?? "");
  if (!parsed || parsed[1].length !== secret.length) return false;
  return timingSafeEqual(Buffer.from(parsed[1]), Buffer.from(secret));
}

function authorize(request, config, role, required = false) {
  check(originAllowed(request), 403, "Origem da requisição não autorizada.");
  if (role === "device") {
    check(hasToken(request, config.deviceToken), 401, "Credencial do dispositivo ausente ou inválida.");
    return;
  }
  if (config.operatorToken) {
    check(hasToken(request, config.operatorToken), 401, "Credencial do operador ausente ou inválida.");
    return;
  }
  check(LOOPBACK.has(request.socket.remoteAddress) && LOCAL_HOST.test(request.headers.host ?? ""),
    403, "Acesso restrito ao operador local.");
  check(!required, 403, "Esta operação requer a configuração de credencial do operador.", "OPERATOR_TOKEN_REQUIRED");
}

function json(response, status, body, headers = {}) {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  const length = serialized === undefined ? {} : { "Content-Length": Buffer.byteLength(serialized) };
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...length, ...headers,
  });
  response.end(serialized);
}

function readBody(request, limit = BODY_LIMITS.standard) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => reject(new HttpError(413, `O corpo da requisição excede ${limit} bytes.`));
    if (Number(request.headers["content-length"]) > limit) {
      request.resume();
      tooLarge();
      return;
    }
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        tooLarge();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > limit) return;
      try {
        const value = size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        check(value && typeof value === "object" && !Array.isArray(value), 400, "Informe um objeto JSON.");
        resolve(value);
      } catch (error) {
        reject(error instanceof HttpError ? error : new HttpError(400, "O corpo da requisição deve ser um JSON válido."));
      }
    });
    request.on("error", reject);
  });
}

function csvCell(value) {
  if (value == null) return "";
  if (typeof value === "number") return String(value);
  let content = String(value);
  if (/^(?:[\u0000-\u001f]|[\s\uFEFF]*[=+\-@])/u.test(content)) content = "'" + content;
  return '"' + content.replaceAll('"', '""') + '"';
}

function csv(response, filename, headers, rows) {
  response.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
  });
  const lines = [headers, ...rows].map((row) => row.map(csvCell).join(","));
  response.end("\ufeff" + lines.join("\r\n") + "\r\n");
}

const csvChannels = Object.entries(CHANNELS).map(([key, [, , , unit]]) => [key, unit]);
const SUMMARY_STATS = [
  "media", "mediana", "moda", "resolucao_moda", "desvio_padrao", "minimo", "maximo", "n_validas", "n_descartadas",
];

function exportMeasurements(response, rows) {
  const headers = ["origem", "participante", "sessao_id", "medicao_id", "referencia_mg_dl", "device_id",
    "status_coleta", "qualidade", "motivo", "tentativa_aceita", "duracao_ms", "n_validas", "n_descartadas",
    ...csvChannels.flatMap(([key, unit]) => SUMMARY_STATS.map((stat) =>
      `${key}_${stat} [${stat.startsWith("n_") ? "amostras" : unit}]`))];
  csv(response, "glicsense-medicoes.csv", headers, rows.map((row) => {
    const byChannel = new Map(row.statistics.map((item) => [item.variavel, item]));
    return [
      row.source, row.participant_code, row.sessionId, row.id, row.referenceMgDl, row.device_id,
      row.status_coleta, row.quality_status, row.failure_reason, row.accepted_attempt_id, row.attempt?.duration_ms,
      row.attempt?.valid_count, row.attempt?.discarded_count,
      ...csvChannels.flatMap(([key]) => SUMMARY_STATS.map((stat) => byChannel.get(key)?.[stat])),
    ];
  }));
}

function exportSamples(response, detail) {
  csv(response, `glicsense-medicao-${detail.id}-amostras.csv`,
    ["origem", "sessao_id", "medicao_id", "tentativa_id", "sample_index", "t_ms", "amostra_valida", "flags",
      ...csvChannels.map(([key, unit]) => `${key} [${unit}]`)],
    detail.samples.map((sample) => [
      detail.source, detail.sessionId, detail.id, detail.selected_attempt_id, sample.sample_index, sample.t_ms,
      Number(sample.amostra_valida), sample.flags.join("|"), ...csvChannels.map(([key]) => sample.dados[key]),
    ]));
}

module.exports = { loadConfig, authorize, json, readBody, csvCell, exportMeasurements, exportSamples };
