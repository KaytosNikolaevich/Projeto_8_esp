const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const Database = require("better-sqlite3");
const { migrate } = require("../database/migrate");
const { createCollectionStore } = require("../lib/collection-store");
const { createSheetSync } = require("../lib/sheet-sync");
const { FIELDS, sheetSettings, createSheetTransport } = require("../lib/sheet-transport");

const ENDPOINT = "https://script.google.com/macros/s/teste-sintetico/exec";
const RESPONSE_URL = "https://script.googleusercontent.com/macros/echo?key=sintetica";
const SHEET_URL = "https://docs.google.com/spreadsheets/d/planilha-de-teste/edit";
const TOKEN = "1".repeat(64);
const CONFIG = { deviceId: "ESP32-SIM-TEST", deviceToken: "device", operatorToken: "operator", source: "experimental" };

function fakeGoogle() {
  const cells = [];
  let maxRows = 3;
  let exists = false;
  let locked = false;
  const range = (line, column, count, width) => ({
    getValues: () => Array.from({ length: count }, (_, offset) =>
      Array.from({ length: width }, (_, idx) => cells[line + offset - 1]?.[column + idx - 1] ?? "")),
    setValues(values) {
      assert.equal(locked, true);
      assert.equal(values.length, count);
      assert.ok(line + count - 1 <= maxRows);
      for (let i = 0; i < count; i++) {
        assert.equal(values[i].length, width);
        cells[line + i - 1] ??= [];
        for (let j = 0; j < width; j++) cells[line + i - 1][column + j - 1] = values[i][j];
      }
    },
  });
  const tab = {
    getLastRow: () => cells.length,
    getRange: range,
    getRangeList: () => ({ setNumberFormat() {} }),
    getMaxRows: () => maxRows,
    insertRowsAfter: (line, count) => { assert.equal(line, maxRows); maxRows += count; },
    setFrozenRows() {},
  };
  const book = {
    getSheetByName: (name) => exists && name === "GlicSense" ? tab : null,
    insertSheet(name) { assert.equal(name, "GlicSense"); exists = true; return tab; },
    getUrl: () => SHEET_URL,
  };
  const context = vm.createContext({
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: (key) =>
        ({ GLICSENSE_SYNC_TOKEN: TOKEN, GLICSENSE_SPREADSHEET_ID: "planilha-de-teste" })[key] }),
    },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput: (body) => ({ setMimeType: () => body }),
    },
    LockService: {
      getScriptLock: () => ({
        tryLock() { assert.equal(locked, false); locked = true; return true; },
        releaseLock() { assert.equal(locked, true); locked = false; },
      }),
    },
    SpreadsheetApp: {
      openById: (id) => { assert.equal(locked, true); assert.equal(id, "planilha-de-teste"); return book; },
      flush: () => { assert.equal(locked, true); },
    },
  });
  const script = fs.readFileSync(path.join(__dirname, "..", "google-apps-script", "GlicSense.gs"), "utf8");
  vm.runInContext(script, context);
  function call(action, rows, token = TOKEN) {
    return JSON.parse(context.doPost({ postData: { contents: JSON.stringify({ action, rows, token, version: 1 }) } }));
  }
  return { call, cells };
}

function newLocalDatabase() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  const store = createCollectionStore(db, CONFIG);
  return {
    db,
    session(code) {
      const patient = db.prepare(`INSERT INTO patients (participant_code, age_range, sex)
        VALUES (?, '30–39', 'F')`).run(code);
      return Number(db.prepare("INSERT INTO sessions (patient_id, notes) VALUES (?, ?)").run(
        patient.lastInsertRowid, "Observação que fica apenas no banco local",
      ).lastInsertRowid);
    },
    measure(sessionId, referenceMgDl, device_id = null) {
      const legacy = JSON.stringify({ referenceMgDl, optical: 12345 });
      return store.createMeasurement({ sessionId, referenceMgDl, rawData: legacy, processedData: legacy, device_id });
    },
  };
}

test("planilha habilita apenas destino HTTPS válido com credenciais distintas e base experimental", () => {
  const configured = { GLICSENSE_SHEETS_URL: ENDPOINT, GLICSENSE_SHEETS_TOKEN: TOKEN };
  assert.equal(sheetSettings(configured, CONFIG).endpoint, ENDPOINT);
  assert.equal(sheetSettings(configured, { ...CONFIG, source: "synthetic" }).configured, false);
  assert.match(sheetSettings(configured, { ...CONFIG, operatorToken: TOKEN }).error, /exclusiva/);
  assert.match(sheetSettings({ ...configured, GLICSENSE_SHEETS_URL: "http://exemplo.com/exec" }, CONFIG).error, /Apps Script/);
  assert.deepEqual(sheetSettings({}, CONFIG), { configured: false });
});

test("cliente segue apenas redirecionamento de leitura do Google sem reenviar a credencial", async () => {
  const calls = [];
  const transport = createSheetTransport({ endpoint: ENDPOINT, token: TOKEN }, async (url, options) => {
    calls.push([String(url), options]);
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: RESPONSE_URL } });
    return Response.json({ ok: true, rows: [], spreadsheet_url: SHEET_URL });
  });
  assert.deepEqual(await transport.pull(), { ok: true, rows: [], spreadsheet_url: SHEET_URL });
  assert.equal(calls[0][1].method, "POST");
  assert.equal(JSON.parse(calls[0][1].body).token, TOKEN);
  assert.equal(calls[1][1].method, "GET");
  assert.equal(calls[1][1].body, undefined);
  assert.equal(calls[1][1].headers, undefined);
  const invalid = createSheetTransport({ endpoint: ENDPOINT, token: TOKEN }, async () =>
    new Response(null, { status: 302, headers: { location: "https://example.invalid" } }));
  assert.match((await invalid.pull()).error, /Sem resposta/);
});

test("dois PCs sincronizam cadastros distintos, preservam a fila offline e atualizam a mesma linha", async () => {
  const first = newLocalDatabase();
  const second = newLocalDatabase();
  const oldSession = first.session("ANTIGO-A");
  first.measure(oldSession, 84);
  const parent = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, "glicsense-sync-test-"));
  const statePath = path.join(directory, "pc-a.sqlite");
  const google = fakeGoogle();
  let rejectUntilOnline = true;
  let loseAck = true;
  const remoteA = {
    async push(rows) {
      if (rejectUntilOnline) return { error: "Rede temporariamente indisponível." };
      const delivered = google.call("push", rows);
      if (loseAck) {
        loseAck = false;
        return { error: "Resposta perdida." };
      }
      return delivered;
    },
    async pull() { return google.call("pull"); },
  };
  const makeA = () => createSheetSync({
    database: first.db, state: new Database(statePath), endpoint: ENDPOINT, remote: remoteA,
  });
  let pcA = makeA();
  const pcB = createSheetSync({
    database: second.db, state: new Database(":memory:"), endpoint: ENDPOINT,
    remote: { push: async (rows) => google.call("push", rows), pull: async () => google.call("pull") },
  });
  try {
    assert.deepEqual(google.call("pull", undefined, "0".repeat(64)), { ok: false, code: "TOKEN" });
    assert.deepEqual(google.call("pull"), { ok: true, rows: [], spreadsheet_url: SHEET_URL });
    const a = first.measure(oldSession, 92, CONFIG.deviceId);
    await pcA.runOnce();
    assert.equal(pcA.view().pending, 2);
    assert.equal(first.db.prepare("SELECT COUNT(*) AS n FROM measurements").get().n, 2);
    assert.equal(google.cells.length, 0);

    await pcA.close();
    pcA = makeA();
    assert.equal(pcA.view().pending, 2);
    rejectUntilOnline = false;
    await pcA.runOnce();
    assert.equal(pcA.view().error, "Resposta perdida.");
    assert.deepEqual(google.cells[0], FIELDS);
    assert.equal(google.cells.length, 3);
    await pcA.runOnce();
    assert.equal(google.cells.length, 3);
    assert.equal(pcA.view().pending, 0);
    const sharedA = pcA.view().records.find((entry) => entry.tipo === "MEDICAO");
    assert.equal(sharedA.referencia_mg_dl, 92);
    assert.equal(sharedA.revisao, 1);
    assert.equal(sharedA.estado, "PENDING");

    await pcB.runOnce();
    assert.equal(pcB.view().spreadsheet_url, SHEET_URL);
    assert.equal(pcB.view().records.length, 2);
    assert.ok(pcB.view().records.some((record) => record.id_global === sharedA.id_global));
    assert.equal(second.db.prepare("SELECT COUNT(*) AS n FROM measurements").get().n, 0);

    const bSession = second.session("NOVO-B");
    second.measure(bSession, 104);
    await pcB.runOnce();
    assert.equal(pcB.view().records.length, 4);
    const sharedB = pcB.view().records.find((entry) => entry.referencia_mg_dl === 104);
    assert.notEqual(sharedA.id_global, sharedB.id_global);
    assert.notEqual(sharedA.pc, sharedB.pc);
    const lineA = google.cells.findIndex(([id]) => id === sharedA.id_global);
    const stale = google.cells[lineA].map((cell) => cell === "" ? null : cell);
    first.db.prepare(`UPDATE measurements SET status_coleta = 'COMPLETED', quality_status = 'VALID'
      WHERE id = ?`).run(a.id);
    await pcA.runOnce();
    assert.equal(google.cells.length, 5);
    assert.equal(google.cells[lineA][0], sharedA.id_global);
    assert.equal(google.cells[lineA][1], 2);
    assert.equal(google.cells[lineA][8], "COMPLETED");
    assert.ok(google.call("push", [stale]).ok);
    assert.equal(google.cells[lineA][8], "COMPLETED");
    assert.equal(google.cells.length, 5);
    assert.doesNotMatch(JSON.stringify(google.cells), /Observação|30–39|12345/);

    await pcA.close();
    pcA = makeA();
    assert.ok(pcA.view().records.some((record) => record.estado === "COMPLETED"));
    assert.equal(pcA.view().spreadsheet_url, SHEET_URL);
    assert.equal(pcA.view().pending, 0);
    const harmful = google.cells[lineA].map((cell) => cell === "" ? null : cell);
    harmful[1]++;
    harmful[5] = "=1+1";
    assert.deepEqual(google.call("push", [harmful]), { ok: false, code: "INVALID" });
    assert.notEqual(google.cells[lineA][5], "=1+1");
    const sessionWithFormula = google.cells[1].map((cell) => cell === "" ? null : cell);
    sessionWithFormula[1]++;
    sessionWithFormula[9] = "=1+1";
    assert.deepEqual(google.call("push", [sessionWithFormula]), { ok: false, code: "INVALID" });
  } finally {
    await pcA.close();
    await pcB.close();
    first.db.close();
    second.db.close();
    const actual = fs.realpathSync(directory);
    assert.equal(path.dirname(actual), parent);
    assert.match(path.basename(actual), /^glicsense-sync-test-/);
    fs.rmSync(actual, { recursive: true });
  }
});
