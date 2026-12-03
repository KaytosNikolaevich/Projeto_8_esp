const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const schema = readFileSync(join(__dirname, "schema.sql"), "utf8");
const SCHEMA_VERSION = 1;

function migrate(database, { allowLegacy = false, source = "experimental" } = {}) {
  return database.transaction(() => {
    const version = database.pragma("user_version", { simple: true });
    if (version === SCHEMA_VERSION) {
      const row = database.prepare("SELECT source FROM collection_environment WHERE id = 1").get();
      if (row?.source !== source) throw new Error("O tipo da base não corresponde ao ambiente configurado.");
      return;
    }
    if (version !== 0) throw new Error(`Versão do SQLite não suportada pelo GlicSense (${version}).`);

    const legacy = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'measurements'").get();
    if (legacy) {
      if (!allowLegacy || source !== "experimental") {
        throw new Error("Migração da base existente requer backup restaurável e GLICSENSE_ALLOW_MIGRATION=1.");
      }
      database.exec(`
        ALTER TABLE measurements ADD COLUMN device_id TEXT REFERENCES devices(device_id);
        ALTER TABLE measurements ADD COLUMN status_coleta TEXT NOT NULL DEFAULT 'LEGACY' CHECK (status_coleta IN (
          'LEGACY', 'PENDING', 'WAITING_FINGER', 'STABILIZING', 'COLLECTING', 'PROCESSING',
          'UPLOADING', 'COMPLETED', 'ERROR', 'INVALID', 'CANCELLED'
        ));
        ALTER TABLE measurements ADD COLUMN accepted_attempt_id TEXT REFERENCES measurement_attempts(attempt_id);
        ALTER TABLE measurements ADD COLUMN updated_at TEXT;
        ALTER TABLE measurements ADD COLUMN started_at TEXT;
        ALTER TABLE measurements ADD COLUMN completed_at TEXT;
        ALTER TABLE measurements ADD COLUMN quality_status TEXT CHECK (quality_status IN ('VALID', 'WITH_WARNINGS', 'INVALID'));
        ALTER TABLE measurements ADD COLUMN failure_reason TEXT;
      `);
    }
    database.exec(schema);
    database.prepare("INSERT INTO collection_environment (id, source) VALUES (1, ?)").run(source);
    if (database.pragma("foreign_key_check").length) throw new Error("Chaves estrangeiras inconsistentes na migração.");
    database.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}

module.exports = { migrate, SCHEMA_VERSION };
