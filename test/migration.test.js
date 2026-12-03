const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { migrate, SCHEMA_VERSION } = require("../database/migrate");
const { createCollectionStore } = require("../lib/collection-store");
const { csvCell, loadConfig } = require("../lib/http");
const { summarize } = require("../lib/statistics");

const original = fs.readFileSync(path.join(__dirname, "fixtures", "schema-v0.sql"), "utf8");

test("migração aditiva com backup WAL, reexecução e restauração sintética de v0", async () => {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(tempRoot, "glicsense-rollback-"));
  const legacy = new Database(path.join(directory, "original.sqlite"));
  let restored;
  try {
    legacy.pragma("journal_mode = WAL");
    legacy.pragma("wal_autocheckpoint = 0");
    legacy.exec(original);
    legacy.exec(`
      INSERT INTO patients(id, participant_code) VALUES (7, 'SIM-LEGADO');
      INSERT INTO sessions(id, patient_id, status) VALUES (12, 7, 'closed');
      INSERT INTO measurements(id, session_id, reference_mg_dl, raw_data, processed_data)
      VALUES (35, 12, 94.25, '{"referenceMgDl":94.25,"optical":0.482345}', '{"referenceMgDl":94.25,"optical":0.4823}');
    `);
    const previous = legacy.prepare("SELECT * FROM measurements").get();
    const rootCopy = path.join(directory, "pre-migration.sqlite");
    await legacy.backup(rootCopy);
    assert.throws(() => migrate(legacy), /backup restaurável/);
    assert.equal(legacy.pragma("user_version", { simple: true }), 0);
    migrate(legacy, { allowLegacy: true });
    migrate(legacy);
    assert.equal(legacy.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    assert.equal(legacy.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(legacy.pragma("foreign_key_check"), []);
    const config = { deviceId: "ESP32-SIM", deviceToken: "sim", source: "experimental" };
    const collection = createCollectionStore(legacy, config);
    const row = collection.detail(35);
    assert.equal(row.status_coleta, "LEGACY");
    assert.equal(row.referenceMgDl, 94.25);
    assert.equal(row.optical, 0.4823);
    assert.equal(row.raw.optical, 0.482345);
    assert.equal(row.sessionId, 12);
    assert.equal(row.participant_code, "SIM-LEGADO");
    assert.equal(collection.pending(config.deviceId), false);
    assert.equal(collection.claim(config.deviceId, { boot_id: "sim-boot", firmware_version: "sim" }), null);

    const copy = new Database(rootCopy, { readonly: true, fileMustExist: true });
    const isolated = path.join(directory, "restored.sqlite");
    try { await copy.backup(isolated); } finally { copy.close(); }
    restored = new Database(isolated, { readonly: true, fileMustExist: true });
    assert.equal(restored.pragma("user_version", { simple: true }), 0);
    assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(restored.pragma("foreign_key_check"), []);
    assert.deepEqual(restored.prepare("SELECT * FROM measurements").get(), previous);
  } finally {
    restored?.close();
    legacy.close();
    const actual = fs.realpathSync(directory);
    assert.equal(path.dirname(actual), tempRoot);
    assert.match(path.basename(actual), /^glicsense-rollback-/);
    fs.rmSync(actual, { recursive: true });
  }
});

test("instalação limpa e separação persistente entre base sintética e experimental", () => {
  const database = new Database(":memory:");
  try {
    migrate(database, { source: "synthetic" });
    migrate(database, { source: "synthetic" });
    assert.throws(() => migrate(database), /tipo da base/);
    assert.equal(database.pragma("user_version", { simple: true }), 1);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM measurements").get().count, 0);
    assert.throws(() => loadConfig({ GLICSENSE_SIMULATION: "1" }, "127.0.0.1"), /DATA_DIRECTORY/);
    assert.throws(() => loadConfig({}, "0.0.0.0"), /GLICSENSE_DEVICE_TOKEN/);
    const token = "x".repeat(24);
    assert.throws(() => loadConfig({ GLICSENSE_DEVICE_TOKEN: token, GLICSENSE_OPERATOR_TOKEN: token }, "127.0.0.1"), /distintas/);
  } finally {
    database.close();
  }
});

test("estatísticas conhecidas, sinais negativos, nulos, agrupamento e moda indefinida", () => {
  const data = summarize([-2, 1, 1, null, 4], 1);
  assert.deepEqual(data, {
    media: 1, mediana: 1, moda: 1, resolucao_moda: 1, desvio_padrao: Math.sqrt(6),
    minimo: -2, maximo: 4, n_validas: 4, n_descartadas: 1,
  });
  assert.equal(summarize([2, 2, 3, 3], 1).moda, null);
  assert.equal(summarize([0.12, 0.12]).moda, null);
  assert.equal(summarize([0.12, 0.13, 0.31], 0.1).moda, 0.1);
  assert.equal(summarize([3.2]).desvio_padrao, null);
  assert.equal(summarize([null]).mediana, null);
  assert.equal(summarize([2, 4]).mediana, 3);
});

test("CSV preserva números negativos e neutraliza texto com fórmula", () => {
  assert.equal(csvCell(-2.5), "-2.5");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell(" \t=1+1"), '"\' \t=1+1"');
  assert.equal(csvCell("@import"), '"\'@import"');
});
