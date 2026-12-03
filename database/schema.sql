PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS patients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  participant_code TEXT NOT NULL UNIQUE,
  age_range TEXT,
  sex TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  notes TEXT
);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  firmware_version TEXT,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS measurements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  reference_mg_dl REAL NOT NULL CHECK (reference_mg_dl BETWEEN 20 AND 600),
  raw_data TEXT NOT NULL,
  processed_data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  device_id TEXT REFERENCES devices(device_id),
  status_coleta TEXT NOT NULL DEFAULT 'LEGACY' CHECK (status_coleta IN (
    'LEGACY', 'PENDING', 'WAITING_FINGER', 'STABILIZING', 'COLLECTING', 'PROCESSING',
    'UPLOADING', 'COMPLETED', 'ERROR', 'INVALID', 'CANCELLED'
  )),
  accepted_attempt_id TEXT REFERENCES measurement_attempts(attempt_id),
  updated_at TEXT,
  started_at TEXT,
  completed_at TEXT,
  quality_status TEXT CHECK (quality_status IN ('VALID', 'WITH_WARNINGS', 'INVALID')),
  failure_reason TEXT
);

CREATE TABLE IF NOT EXISTS measurement_attempts (
  attempt_id TEXT PRIMARY KEY,
  measurement_id INTEGER NOT NULL REFERENCES measurements(id),
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  boot_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'WAITING_FINGER', 'STABILIZING', 'COLLECTING', 'PROCESSING', 'UPLOADING',
    'COMPLETED', 'ERROR', 'INVALID', 'CANCELLED'
  )),
  lease_expires_at TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  phase_started_at TEXT NOT NULL,
  phase_started_ms INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  collecting_ms INTEGER,
  processing_ms INTEGER,
  capture_started_ms INTEGER,
  duration_ms INTEGER,
  valid_count INTEGER,
  discarded_count INTEGER,
  firmware_version TEXT NOT NULL,
  timing_json TEXT NOT NULL,
  config_json TEXT,
  quality_flags TEXT,
  failure_reason TEXT,
  status_hash TEXT,
  result_hash TEXT
);

CREATE TABLE IF NOT EXISTS measurement_samples (
  attempt_id TEXT NOT NULL REFERENCES measurement_attempts(attempt_id),
  sample_index INTEGER NOT NULL CHECK (sample_index >= 0),
  t_ms INTEGER NOT NULL CHECK (t_ms >= 0),
  max_ir_bruto REAL, max_red_bruto REAL, max_ir_filtrado REAL, max_red_filtrado REAL,
  mcp_base_v REAL, mcp_jitter_mv REAL, led940_on_v REAL, led940_delta_mv REAL,
  amostra_valida INTEGER NOT NULL CHECK (amostra_valida IN (0, 1)),
  flags TEXT NOT NULL,
  PRIMARY KEY (attempt_id, sample_index)
);

CREATE TABLE IF NOT EXISTS measurement_sample_batches (
  attempt_id TEXT NOT NULL REFERENCES measurement_attempts(attempt_id),
  batch_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  PRIMARY KEY (attempt_id, batch_id)
);

CREATE TABLE IF NOT EXISTS measurement_statistics (
  attempt_id TEXT NOT NULL REFERENCES measurement_attempts(attempt_id),
  variavel TEXT NOT NULL,
  media REAL, mediana REAL, moda REAL, resolucao_moda REAL,
  desvio_padrao REAL, minimo REAL, maximo REAL,
  n_validas INTEGER NOT NULL, n_descartadas INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, variavel)
);

CREATE TABLE IF NOT EXISTS diagnostics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  measurement_id INTEGER REFERENCES measurements(id),
  attempt_id TEXT REFERENCES measurement_attempts(attempt_id),
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  uptime_ms INTEGER NOT NULL,
  modo TEXT NOT NULL,
  dedo_detectado INTEGER NOT NULL CHECK (dedo_detectado IN (0, 1)),
  saude_geral TEXT NOT NULL,
  max30105 TEXT NOT NULL, ads1115 TEXT NOT NULL, mcp6002_bpw TEXT NOT NULL,
  mosfet_940 TEXT NOT NULL, lcd TEXT NOT NULL, wifi_rssi INTEGER,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  UNIQUE (device_id, event_id)
);

CREATE TABLE IF NOT EXISTS collection_environment (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  source TEXT NOT NULL CHECK (source IN ('experimental', 'synthetic'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_patient ON sessions(patient_id);
CREATE INDEX IF NOT EXISTS idx_measurements_session ON measurements(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_measurement_device ON measurements(device_id)
  WHERE status_coleta IN ('PENDING', 'WAITING_FINGER', 'STABILIZING', 'COLLECTING', 'PROCESSING', 'UPLOADING');
CREATE UNIQUE INDEX IF NOT EXISTS idx_active_attempt_device ON measurement_attempts(device_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_attempts_measurement ON measurement_attempts(measurement_id, started_at);
CREATE INDEX IF NOT EXISTS idx_active_attempt_lease ON measurement_attempts(lease_expires_at) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_diagnostics_device ON diagnostics(device_id, id);
CREATE INDEX IF NOT EXISTS idx_diagnostics_attempt ON diagnostics(attempt_id, id);
