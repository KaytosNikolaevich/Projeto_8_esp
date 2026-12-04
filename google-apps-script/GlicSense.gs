const TAB = "GlicSense";
const HEADERS = [
  "id_global", "revisao", "tipo", "id_sessao", "pc", "codigo_participante", "criado_utc",
  "atualizado_utc", "estado", "referencia_mg_dl", "qualidade", "amostras_validas", "duracao_ms",
  "mediana_max_ir_bruto", "mediana_max_red_bruto", "mediana_max_ir_filtrado", "mediana_max_red_filtrado",
  "mediana_mcp_base_v", "mediana_mcp_jitter_mv", "mediana_led940_on_v", "mediana_led940_delta_mv",
];
const MAX_BATCH = 25;
const MAX_HISTORY = 200;
const GLOBAL_ID = /^[a-f0-9-]{36}-(?:s|m)-[1-9]\d*$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const STATES = new Set([
  "ABERTA", "ENCERRADA", "LEGACY", "PENDING", "WAITING_FINGER", "STABILIZING", "COLLECTING",
  "PROCESSING", "UPLOADING", "COMPLETED", "ERROR", "INVALID", "CANCELLED",
]);

function result(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

function sameToken(expected, actual) {
  if (typeof actual !== "string" || actual.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  return difference === 0;
}

function validEntry(row) {
  if (!Array.isArray(row) || row.length !== HEADERS.length) return false;
  const [id, revision, type, session, pc, code, created, updated, status, reference, quality] = row;
  const nullableDate = (date) => date == null || (typeof date === "string" && UTC.test(date));
  const matchesType = type === "SESSAO" ? id === session && reference == null && ["ABERTA", "ENCERRADA"].includes(status) :
    type === "MEDICAO" && typeof id === "string" && id.includes("-m-") &&
      Number.isFinite(reference) && reference >= 20 && reference <= 600;
  return typeof id === "string" && GLOBAL_ID.test(id) && Number.isSafeInteger(revision) && revision >= 1 &&
    typeof session === "string" && GLOBAL_ID.test(session) && session.startsWith(id.slice(0, 36) + "-s-") &&
    pc === "PC-" + id.slice(0, 8) && typeof code === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,39}$/u.test(code) &&
    nullableDate(created) && nullableDate(updated) && STATES.has(status) && matchesType &&
    (quality == null || ["VALID", "WITH_WARNINGS", "INVALID"].includes(quality)) &&
    row.slice(11).every((value) => value == null || Number.isFinite(value));
}

function getTab(book, write) {
  const target = book.getSheetByName(TAB);
  if (!target && !write) return null;
  const sheet = target || book.insertSheet(TAB);
  if (sheet.getLastRow() === 0) {
    if (!write) return null;
    sheet.getRangeList(["A:A", "C:I", "K:K"]).setNumberFormat("@");
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    sheet.setFrozenRows(1);
  }
  const existing = sheet.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  if (!HEADERS.every((header, i) => existing[i] === header)) throw new Error("HEADERS");
  return sheet;
}

function upsertRows(sheet, rows) {
  const lastRow = sheet.getLastRow();
  const index = new Map();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, 2).getValues().forEach(([id, revision], offset) => {
      if (typeof id === "string" && GLOBAL_ID.test(id)) {
        if (index.has(id)) throw new Error("HEADERS");
        index.set(id, { line: 2 + offset, revision: Number(revision) });
      }
    });
  }
  const additional = [];
  for (const row of rows) {
    const found = index.get(row[0]);
    const display = row.map((value) => value ?? "");
    if (!found) additional.push(display);
    else if (row[1] > found.revision) sheet.getRange(found.line, 1, 1, HEADERS.length).setValues([display]);
  }
  if (additional.length) {
    const missing = lastRow + additional.length - sheet.getMaxRows();
    if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing);
    sheet.getRange(lastRow + 1, 1, additional.length, HEADERS.length).setValues(additional);
  }
  SpreadsheetApp.flush();
  return rows.map((row) => row.slice(0, 2));
}

function readRows(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return [];
  const count = Math.min(MAX_HISTORY, sheet.getLastRow() - 1);
  const first = sheet.getLastRow() - count + 1;
  return sheet.getRange(first, 1, count, HEADERS.length).getValues().reverse()
    .map((row) => row.map((cell) => cell instanceof Date ? cell.toISOString() : cell === "" ? null : cell))
    .filter(validEntry);
}

function doPost(e) {
  let request;
  try {
    const text = e?.postData?.contents;
    if (!text || text.length > 65_536) return result({ ok: false, code: "INVALID" });
    request = JSON.parse(text);
  } catch {
    return result({ ok: false, code: "INVALID" });
  }
  const properties = PropertiesService.getScriptProperties();
  const token = properties.getProperty("GLICSENSE_SYNC_TOKEN");
  const sheetId = properties.getProperty("GLICSENSE_SPREADSHEET_ID");
  if (!/^[A-Fa-f0-9]{64}$/.test(token ?? "") || !sheetId) return result({ ok: false, code: "STORAGE" });
  if (!sameToken(token, request?.token)) return result({ ok: false, code: "TOKEN" });
  const push = request.action === "push";
  if (request.version !== 1 || (!push && request.action !== "pull")) return result({ ok: false, code: "INVALID" });
  const rows = request.rows;
  if (push && (!Array.isArray(rows) || !rows.length || rows.length > MAX_BATCH ||
    !rows.every(validEntry) || new Set(rows.map((row) => row[0])).size !== rows.length)) {
    return result({ ok: false, code: "INVALID" });
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return result({ ok: false, code: "BUSY" });
  try {
    const book = SpreadsheetApp.openById(sheetId);
    const sheet = getTab(book, push);
    return push ? result({ ok: true, ack: upsertRows(sheet, rows) }) :
      result({ ok: true, rows: readRows(sheet), spreadsheet_url: book.getUrl() });
  } catch (error) {
    return result({ ok: false, code: error.message === "HEADERS" ? "HEADERS" : "STORAGE" });
  } finally {
    lock.releaseLock();
  }
}
