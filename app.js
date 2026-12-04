let operatorToken = "";
const api = {
  async request(path, options = {}) {
    const response = await fetch(`/api${path}`, {
      ...options,
      headers: {
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(operatorToken ? { Authorization: `Bearer ${operatorToken}` } : {}),
      },
      cache: "no-store",
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      const error = new Error(payload.error || "Não foi possível concluir a operação.");
      error.status = response.status;
      throw error;
    }
    return options.csv ? response.blob() : response.json();
  },
};

const $ = (selector) => document.querySelector(selector);
const elements = {
  operatorForm: $("#operator-form"),
  startForm: $("#start-session-form"),
  measurementForm: $("#measurement-form"),
  deviceSelect: $("#measurement-device"),
  save: $("#save-measurement"),
  close: $("#close-session-button"),
  activePanel: $("#active-session-panel"),
  measurementList: $("#measurement-list"),
  sessionsBody: $("#sessions-table-body"),
  historyBody: $("#history-body"),
  toast: $("#toast"),
  dialog: $("#session-dialog"),
  dialogContent: $("#dialog-content"),
  summaryExport: $("#summary-export"),
};

const STATUS = {
  LEGACY: "Referência manual", PENDING: "Pendente", WAITING_FINGER: "Aguardando dedo",
  STABILIZING: "Estabilizando", COLLECTING: "Coletando", PROCESSING: "Processando",
  UPLOADING: "Enviando", COMPLETED: "Concluída", ERROR: "Erro", INVALID: "Inválida", CANCELLED: "Cancelada",
};
const QUALITY = { VALID: "Válida", WITH_WARNINGS: "Com alertas", INVALID: "Inválida" };
const HEALTH = { OK: "OK", ALERTA: "Alerta", FALHA: "Falha", DESCONHECIDO: "Indisponível" };
const REASON = {
  FINGER_REMOVED: "Dedo retirado antes do fim", FINGER_TIMEOUT: "Tempo de espera pelo dedo esgotado",
  SENSOR_FAILURE: "Falha em sensor essencial", QUALITY: "Falha de qualidade do sinal",
  BUFFER_FULL: "Limite de amostras atingido", RESULT_REJECTED: "Resultado recusado",
  NETWORK_TIMEOUT: "Tempo de rede esgotado", LEASE_EXPIRED: "Reserva expirada",
  INSUFFICIENT_QUALITY: "Qualidade ou cobertura insuficiente", OPERATOR_CANCELLED: "Cancelada pelo operador",
};
const CHANNELS = [
  ["max_ir_bruto", "IR bruto", "contagem"], ["max_red_bruto", "RED bruto", "contagem"],
  ["max_ir_filtrado", "IR filtrado", "contagem"], ["max_red_filtrado", "RED filtrado", "contagem"],
  ["mcp_base_v", "Tensão base", "V"], ["mcp_jitter_mv", "Jitter", "mV"],
  ["led940_on_v", "Tensão LED", "V"], ["led940_delta_mv", "Delta LED", "mV"],
];
const COMPONENTS = [
  ["max30105", "MAX30105"], ["ads1115", "ADS1115"], ["mcp6002_bpw", "MCP6002 / BPW34"],
  ["mosfet_940", "MOSFET / LED 940 nm"], ["lcd", "LCD"], ["wifi_rssi", "Wi-Fi"],
];
const BUSY = new Set(["PENDING", "WAITING_FINGER", "STABILIZING", "COLLECTING", "PROCESSING", "UPLOADING"]);
const formatNumber = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 4 });
const dateFormat = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "medium" });
const escapeMap = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value) => String(value ?? "—").replace(/[&<>"']/g, (character) => escapeMap[character]);
const numeric = (value) => Number.isFinite(value) ? formatNumber.format(value) : "—";

let activeSession = null;
let devices = [];
let operatorAuthenticated = false;
let selectionInitialized = false;
let saving = false;
let closing = false;
let refreshSequence = 0;
let dialogSequence = 0;
let toastTimer;

function showToast(message, isError = false) {
  elements.toast.textContent = message;
  elements.toast.classList.toggle("error", isError);
  elements.toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elements.toast.classList.remove("visible"), 3500);
}

function showError(error) {
  if (error.status === 401) {
    operatorToken = "";
    elements.operatorForm.classList.remove("hidden");
    $("#operator-message").textContent = error.message;
  }
  showToast(error.message, true);
}

function formatDate(value) {
  if (!value) return "—";
  const iso = /^\d{4}-\d{2}-\d{2} /.test(value) ? value.replace(" ", "T") + "Z" : value;
  const date = new Date(iso);
  return Number.isNaN(date.valueOf()) ? "—" : dateFormat.format(date);
}

function setHtml(element, html) {
  if (element.dataset.rendered === html) return;
  element.innerHTML = html;
  element.dataset.rendered = html;
}

function statusBadge(row) {
  const style = row.status_coleta === "COMPLETED" ? "status-open" :
    ["ERROR", "INVALID"].includes(row.status_coleta) ? "status-fail" : "status-closed";
  return `<span class="status ${style}">${escapeHtml(STATUS[row.status_coleta] ?? row.status_coleta)}</span>`;
}

function measurementProgress(row) {
  const attempt = row.attempt;
  const field = { STABILIZING: "stabilization_ms", COLLECTING: "collection_ms" }[row.status_coleta];
  if (!field || !attempt?.timing?.[field]) return "";
  const windowMs = attempt.timing[field];
  const elapsed = Date.now() - Date.parse(attempt.phase_started_at);
  const percent = Math.max(0, Math.min(100, Math.floor(elapsed / windowMs * 100)));
  return `<span class="progress-reading"><progress max="100" value="${percent}" aria-label="Progresso estimado"></progress> ${percent}%</span>`;
}

function renderSessions(sessions, count) {
  $("#session-count-label").textContent = `${count} ${count === 1 ? "sessão" : "sessões"}`;
  setHtml(elements.sessionsBody, sessions.length ? sessions.map((session) => `
    <tr>
      <td><span class="participant-cell"><span class="participant-avatar">${escapeHtml(session.participantCode.slice(0, 2).toUpperCase())}</span>${escapeHtml(session.participantCode)}</span></td>
      <td>${formatDate(session.startedAt)}</td>
      <td>${numeric(session.measurementCount)}</td>
      <td><span class="status ${session.status === "open" ? "status-open" : "status-closed"}">${session.status === "open" ? "Em andamento" : "Encerrada"}</span></td>
      <td><button class="table-action" type="button" data-session-id="${escapeHtml(session.id)}">Detalhes</button></td>
    </tr>`).join("") : '<tr><td class="empty-cell" colspan="5">Nenhuma sessão registrada.</td></tr>');
}

const HISTORY_HEADERS = [
  "Participante", "Sessão", "Medição", "Referência (mg/dL)", "Estado", "Qualidade", "Detalhes",
  ...CHANNELS.map(([, label, unit]) => `${label} (${unit})`), "Válidas / descartadas", "Duração (s)",
];
$("#history-head").innerHTML = HISTORY_HEADERS.map((label) => `<th scope="col">${escapeHtml(label)}</th>`).join("");

function renderHistory(rows) {
  setHtml(elements.historyBody, rows.length ? rows.map((row) => {
    const stats = new Map(row.statistics.map((stat) => [stat.variavel, stat.mediana]));
    const duration = row.attempt?.duration_ms;
    const counts = row.attempt?.valid_count == null ? "—" :
      `${numeric(row.attempt.valid_count)} / ${numeric(row.attempt.discarded_count)}`;
    return `<tr>
      <td>${escapeHtml(row.participant_code)}</td><td>${escapeHtml(row.sessionId)}</td><td>#${escapeHtml(row.id)}</td>
      <td>${numeric(row.referenceMgDl)}</td><td>${statusBadge(row)} ${measurementProgress(row)}</td>
      <td>${escapeHtml(QUALITY[row.quality_status])}</td>
      <td><button class="table-action" type="button" data-measurement-id="${escapeHtml(row.id)}">Abrir</button></td>
      ${CHANNELS.map(([key]) => `<td>${numeric(stats.get(key))}</td>`).join("")}
      <td>${counts}</td><td>${numeric(duration == null ? null : duration / 1000)}</td>
    </tr>`;
  }).join("") : `<tr><td class="empty-cell" colspan="${HISTORY_HEADERS.length}">Nenhuma medição registrada.</td></tr>`);
}

function componentValue(key, value) {
  if (value == null || value === "DESCONHECIDO") return "Indisponível";
  if (key === "wifi_rssi") return `${numeric(value)} dBm`;
  return value.replaceAll("_", " ");
}

function renderDevice(state) {
  devices = state.devices;
  operatorAuthenticated = state.operator_authenticated;
  elements.summaryExport.disabled = !operatorAuthenticated;
  elements.summaryExport.title = operatorAuthenticated ? "" : "Configure uma credencial de operador para exportar.";
  $("#simulation-banner").classList.toggle("hidden", state.source !== "synthetic");
  const device = devices[0];
  const diag = device?.telemetry;
  const health = diag ? HEALTH[diag.saude_geral] || "Indisponível" : "Indisponível";
  const availability = device?.acquiring ? "Em aquisição" : device?.online ? "Online" : "Offline";
  const badge = $("#device-badge");
  badge.textContent = availability;
  badge.className = `status ${device?.online ? "status-open" : "status-closed"}`;
  $("#device-status").textContent = `${device?.device_id ?? "ESP32"} · Placa ${health} · Última telemetria ${formatDate(device?.last_seen_at)}${
    device?.firmware_version ? " · Firmware " + device.firmware_version : ""}${diag ? " · " + diag.modo : ""}`;
  setHtml($("#device-components"), COMPONENTS.map(([key, label]) => `
    <div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(componentValue(key, diag?.diagnostico[key]))}</dd></div>`).join(""));

  const selected = elements.deviceSelect.value;
  const options = '<option value="">Somente referência manual</option>' + devices.filter((item) => item.enabled)
    .map((item) => `<option value="${escapeHtml(item.device_id)}">${escapeHtml(item.device_id)}</option>`).join("");
  const current = elements.deviceSelect.dataset.rendered;
  if (current !== options) {
    setHtml(elements.deviceSelect, options);
    if (devices.some((item) => item.enabled && item.device_id === selected)) elements.deviceSelect.value = selected;
  }
  if (!selectionInitialized && device?.enabled) elements.deviceSelect.value = device.device_id;
  selectionInitialized = true;
  updateMeasurementControls();
}

function updateMeasurementControls() {
  const device = devices.find((item) => item.device_id === elements.deviceSelect.value);
  elements.save.disabled = saving || Boolean(device?.occupied);
  $("#measurement-hint").textContent = device?.occupied ?
    "O dispositivo já tem uma medição pendente ou ativa." :
    device ? "O ESP32 atualiza esta medição após a coleta." : "A referência será salva para consulta.";
}

function measurementList(rows) {
  if (!rows.length) return '<p class="table-loading">Nenhuma medição registrada nesta sessão.</p>';
  return rows.map((row) => `<div class="measurement-row">
    <strong>Medição #${escapeHtml(row.id)}</strong><span>${numeric(row.referenceMgDl)} mg/dL</span>
    <span>${statusBadge(row)} ${measurementProgress(row)}</span>
    <button class="table-action" type="button" data-measurement-id="${escapeHtml(row.id)}">Detalhes</button>
  </div>`).join("");
}

function setActiveSession(session, rows, scroll = false) {
  activeSession = session;
  $("#active-session-title").textContent = `Participante ${session.participantCode}`;
  $("#active-session-subtitle").textContent = `Sessão #${session.id} · ${formatDate(session.startedAt)}`;
  elements.activePanel.classList.remove("hidden");
  elements.measurementForm.classList.toggle("hidden", session.status !== "open");
  elements.close.classList.toggle("hidden", session.status !== "open");
  const isBusy = rows.some((row) => BUSY.has(row.status_coleta));
  elements.close.disabled = closing || isBusy;
  elements.close.title = isBusy ? "Conclua ou cancele as coletas antes de encerrar." : "";
  setHtml(elements.measurementList, measurementList(rows));
  if (scroll) elements.activePanel.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function refreshDashboard() {
  const sequence = ++refreshSequence;
  const sessionId = activeSession?.id;
  const updates = await Promise.all([
    api.request("/summary"), api.request("/sessions"), api.request("/measurements"), api.request("/devices"),
    sessionId && api.request(`/sessions/${sessionId}`), sessionId && api.request(`/sessions/${sessionId}/measurements`),
    api.request("/shared-history").catch((error) => error.status === 404
      ? { configured: false }
      : { configured: true, records: [], error: "Histórico compartilhado temporariamente indisponível." }),
  ]).catch((error) => {
    if (sequence === refreshSequence) throw error;
    return null;
  });
  if (!updates || sequence !== refreshSequence) return;
  const [summary, sessions, history, deviceState, session, rows, shared] = updates;
  $("#stat-sessions").textContent = summary.sessions;
  $("#stat-participants").textContent = summary.participants;
  $("#stat-measurements").textContent = summary.measurements;
  elements.operatorForm.classList.add("hidden");
  renderSessions(sessions, summary.sessions);
  renderHistory(history);
  renderDevice(deviceState);
  renderSharedHistory(shared);
  if (session && session.id === activeSession?.id) setActiveSession(session, rows);
}

function grid(headers, rows) {
  return `<div class="table-wrap detail-table" tabindex="0">
    <table><thead><tr>${headers.map((title) => `<th scope="col">${escapeHtml(title)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((cells) => `<tr>${cells.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table>
  </div>`;
}

function renderSharedHistory(state) {
  $("#shared-history").classList.toggle("hidden", !state.configured);
  if (!state.configured) return;
  const message = state.error || (state.last_pull
    ? `Última atualização ${formatDate(state.last_pull)}`
    : "Carregando o histórico da planilha.");
  const pending = state.pending ? ` · ${state.pending} pendente(s) de envio` : "";
  $("#shared-sync-message").textContent = message + pending;
  const link = $("#shared-sheet-link");
  link.classList.toggle("hidden", !state.spreadsheet_url);
  if (state.spreadsheet_url) link.href = state.spreadsheet_url;
  const rows = state.records.map((record) => [
    record.tipo === "SESSAO" ? "Sessão" : "Medição",
    record.codigo_participante,
    record.pc,
    formatDate(record.criado_utc),
    numeric(record.referencia_mg_dl),
    ({ ABERTA: "Aberta", ENCERRADA: "Encerrada" })[record.estado] ?? STATUS[record.estado] ?? record.estado,
  ]);
  setHtml($("#shared-history-rows"), rows.length
    ? grid(["Tipo", "Participante", "PC", "Data", "Referência (mg/dL)", "Estado"], rows)
    : "<p class=\"table-loading\">Nenhum registro compartilhado disponível.</p>");
}

function detailsMarkup(row) {
  const attempt = row.attempts.find((entry) => entry.attempt_id === row.selected_attempt_id);
  const canRetry = row.session_status === "open" && ["ERROR", "INVALID"].includes(row.status_coleta);
  const canCancel = BUSY.has(row.status_coleta);
  const actions = [
    canRetry && `<button class="button button-primary" type="button" data-retry="${row.id}" ${operatorAuthenticated ? "" : "disabled"}>Tentar novamente</button>`,
    canCancel && `<button class="button button-secondary" type="button" data-cancel="${row.id}" ${operatorAuthenticated ? "" : "disabled"}>Cancelar coleta</button>`,
  ].filter(Boolean).join("");
  const attemptChoices = row.attempts.map((entry) => `
    <button type="button" class="table-action" data-measurement-id="${escapeHtml(row.id)}" data-attempt-id="${escapeHtml(entry.attempt_id)}"
      aria-pressed="${entry.attempt_id === row.selected_attempt_id}">
      ${formatDate(entry.started_at)} · ${escapeHtml(STATUS[entry.status])}
    </button>`).join("");
  const channelLabels = new Map(CHANNELS.map(([key, name, unit]) => [key, `${name} (${unit})`]));
  const stats = row.attempt_statistics;
  const statisticsTable = stats.length ? grid(["Canal", "Média", "Mediana", "Moda", "Resolução da moda", "DP amostral", "Mín.", "Máx.", "Válidas", "Desc."],
    stats.map((stat) => [channelLabels.get(stat.variavel), ...[
      "media", "mediana", "moda", "resolucao_moda", "desvio_padrao", "minimo", "maximo", "n_validas", "n_descartadas",
    ].map((key) => numeric(stat[key]))])) : '<p class="dialog-meta">Estatísticas indisponíveis.</p>';
  const samplesTable = row.samples.length ? grid(["Índice", "Tempo (ms)", "Válida", ...channelLabels.values(), "Flags"],
    row.samples.map((sample) => [
      sample.sample_index, sample.t_ms, sample.amostra_valida ? "Sim" : "Não",
      ...CHANNELS.map(([key]) => numeric(sample.dados[key])), sample.flags.join(", "),
    ])) : '<p class="dialog-meta">Amostras indisponíveis.</p>';
  const diagnosticTable = row.diagnostics.length ? grid(
    ["Recebido em", "Uptime (ms)", "Estado", "Modo", "Dedo", "Placa", ...COMPONENTS.map(([, label]) => label)],
    row.diagnostics.map((event) => [formatDate(event.received_at), event.uptime_ms, STATUS[event.status_coleta], event.modo,
      event.dedo_detectado ? "Sim" : "Não", HEALTH[event.saude_geral],
      ...COMPONENTS.map(([key]) => componentValue(key, event.diagnostico[key]))]),
  ) : '<p class="dialog-meta">Diagnóstico indisponível.</p>';
  const legacy = row.status_coleta === "LEGACY" ?
    `<p class="dialog-meta">Óptico ${numeric(row.optical)} · Temperatura ${numeric(row.temperatureC)} °C · Força ${numeric(row.force)}</p>` : "";
  return `<h2 class="dialog-title" id="dialog-title">Medição #${escapeHtml(row.id)}</h2>
    <p class="dialog-meta">${escapeHtml(row.participant_code)} · Sessão #${escapeHtml(row.sessionId)}
      · Referência ${numeric(row.referenceMgDl)} mg/dL · ${escapeHtml(row.device_id)}${row.source === "synthetic" ? " · Dados sintéticos" : ""}</p>
    <p>${statusBadge(row)} ${escapeHtml(QUALITY[row.quality_status] ?? "")} ${escapeHtml(REASON[row.failure_reason] ?? "")}</p>
    ${legacy} ${actions ? `<div class="detail-actions">${actions}</div>` : ""}
    <h3>Tentativas</h3><div class="detail-actions">${attemptChoices || '<span class="dialog-meta">Aguardando tentativa.</span>'}</div>
    ${attempt ? `<p class="dialog-meta">${escapeHtml(attempt.attempt_id)} · ${escapeHtml(attempt.firmware_version)}
      · Válidas ${numeric(attempt.valid_count)} · Descartadas ${numeric(attempt.discarded_count)}
      · Duração ${numeric(attempt.duration_ms)} ms · ${escapeHtml(REASON[attempt.failure_reason] ?? "")}</p>
      <details open><summary>Estatísticas</summary>${statisticsTable}</details>
      <details><summary>Amostras (${row.samples.length})</summary>${samplesTable}
        <button class="table-action" type="button" data-samples-export="${escapeHtml(row.id)}" data-attempt="${escapeHtml(attempt.attempt_id)}" ${operatorAuthenticated ? "" : "disabled"}>Exportar amostras CSV</button>
      </details>
      <details><summary>Diagnóstico (${row.diagnostics.length})</summary>${diagnosticTable}</details>` : ""}`;
}

async function openMeasurement(id, attempt) {
  const sequence = ++dialogSequence;
  const query = attempt ? "?attempt_id=" + encodeURIComponent(attempt) : "";
  const row = await api.request(`/measurements/${id}${query}`);
  if (sequence !== dialogSequence) return;
  setHtml(elements.dialogContent, detailsMarkup(row));
  if (!elements.dialog.open) elements.dialog.showModal();
}

async function openSession(id) {
  const sequence = ++dialogSequence;
  const [session, rows] = await Promise.all([api.request(`/sessions/${id}`), api.request(`/sessions/${id}/measurements`)]);
  if (sequence !== dialogSequence) return;
  setHtml(elements.dialogContent, `<h2 class="dialog-title" id="dialog-title">Participante ${escapeHtml(session.participantCode)}</h2>
    <p class="dialog-meta">Sessão #${escapeHtml(id)} · ${formatDate(session.startedAt)} · ${session.status === "open" ? "Em andamento" : "Encerrada"}</p>
    ${session.notes ? `<p class="dialog-meta">${escapeHtml(session.notes)}</p>` : ""}
    ${session.status === "open" ? `<button class="button button-secondary" type="button" data-resume="${escapeHtml(id)}">Retomar sessão</button>` : ""}
    <div class="dialog-measurements">${measurementList(rows)}</div>`);
  if (!elements.dialog.open) elements.dialog.showModal();
}

async function downloadCsv(path, name) {
  const data = await api.request(path, { csv: true });
  const url = URL.createObjectURL(data);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

elements.operatorForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#operator-token");
  operatorToken = input.value.trim();
  input.value = "";
  try { await refreshDashboard(); } catch (error) { showError(error); }
});

elements.startForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = elements.startForm.querySelector("[type=submit]");
  button.disabled = true;
  try {
    const input = Object.fromEntries(new FormData(elements.startForm));
    const session = await api.request("/sessions", { method: "POST", body: JSON.stringify(input) });
    setActiveSession(session, [], true);
    elements.startForm.reset();
    await refreshDashboard();
    showToast(`Sessão aberta para ${session.participantCode}.`);
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
  }
});

elements.deviceSelect.addEventListener("change", updateMeasurementControls);
elements.measurementForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!activeSession || activeSession.status !== "open" || saving) return;
  const form = new FormData(elements.measurementForm);
  const measurement = { referenceMgDl: Number(form.get("referenceMgDl")) };
  if (form.get("device_id")) measurement.device_id = form.get("device_id");
  saving = true;
  updateMeasurementControls();
  try {
    const saved = await api.request(`/sessions/${activeSession.id}/measurements`, { method: "POST", body: JSON.stringify(measurement) });
    elements.measurementForm.elements.referenceMgDl.value = "";
    await refreshDashboard();
    showToast(`Medição #${saved.id} ${saved.status_coleta === "PENDING" ? "aguardando o ESP32" : "salva"}.`);
  } catch (error) {
    showError(error);
  } finally {
    saving = false;
    updateMeasurementControls();
  }
});

elements.close.addEventListener("click", async () => {
  if (!activeSession || closing) return;
  closing = elements.close.disabled = true;
  try {
    await api.request(`/sessions/${activeSession.id}`, { method: "PATCH" });
    showToast("Sessão encerrada.");
  } catch (error) {
    showError(error);
  } finally {
    closing = false;
    try { await refreshDashboard(); } catch (error) { showError(error); }
  }
});

async function handleAction(event) {
  const button = event.target.closest("button");
  if (!button || button.disabled) return;
  const data = button.dataset;
  try {
    if (data.sessionId) await openSession(data.sessionId);
    else if (data.measurementId) await openMeasurement(data.measurementId, data.attemptId);
    else if (data.resume) {
      const [session, rows] = await Promise.all([
        api.request(`/sessions/${data.resume}`), api.request(`/sessions/${data.resume}/measurements`),
      ]);
      elements.dialog.close();
      setActiveSession(session, rows, true);
    } else if (data.retry || data.cancel) {
      const id = data.retry || data.cancel;
      button.disabled = true;
      await api.request(`/measurements/${id}/${data.retry ? "retry" : "cancel"}`, { method: "POST" });
      await Promise.all([openMeasurement(id), refreshDashboard()]);
      showToast(data.retry ? "Nova tentativa agendada." : "Coleta cancelada.");
    } else if (data.samplesExport) {
      const id = data.samplesExport;
      await downloadCsv(`/measurements/${id}/samples.csv?attempt_id=${encodeURIComponent(data.attempt)}`, `glicsense-medicao-${id}-amostras.csv`);
    }
  } catch (error) {
    if (data.retry || data.cancel) button.disabled = false;
    showError(error);
  }
}

for (const container of [elements.sessionsBody, elements.historyBody, elements.measurementList, elements.dialogContent]) {
  container.addEventListener("click", handleAction);
}
elements.summaryExport.addEventListener("click", () =>
  downloadCsv("/export/measurements.csv", "glicsense-medicoes.csv").catch(showError));
$(".dialog-close").addEventListener("click", () => elements.dialog.close());
elements.dialog.addEventListener("close", () => { dialogSequence++; });

document.querySelectorAll('.nav-link[href^="#"]').forEach((link) => {
  link.addEventListener("click", () => {
    document.querySelector(".nav-link.active")?.classList.remove("active");
    link.classList.add("active");
  });
});

async function poll() {
  try {
    if (operatorToken || elements.operatorForm.classList.contains("hidden")) await refreshDashboard();
  } catch (error) {
    if (error.status === 401) showError(error);
    else $("#device-status").textContent = "API indisponível. Aguardando reconexão.";
  } finally {
    setTimeout(poll, 2500);
  }
}

poll();
