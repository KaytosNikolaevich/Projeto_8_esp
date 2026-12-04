const { CHANNELS } = require("./collection-contract");

const FIELDS = Object.freeze([
  "id_global", "revisao", "tipo", "id_sessao", "pc", "codigo_participante", "criado_utc",
  "atualizado_utc", "estado", "referencia_mg_dl", "qualidade", "amostras_validas", "duracao_ms",
  ...Object.keys(CHANNELS).map((name) => "mediana_" + name),
]);
const MAX_BATCH = 25;
const MAX_HISTORY = 200;
const ERRORS = {
  TOKEN: "A credencial do Google Sheets foi recusada.",
  STORAGE: "Confira a planilha e as propriedades do Apps Script.",
  HEADERS: "O cabeçalho da aba GlicSense diverge do contrato.",
  INVALID: "O Apps Script recusou o formato dos registros.",
  BUSY: "A planilha está ocupada. O envio será retomado automaticamente.",
};

function googleEndpoint(value) {
  try {
    const url = new URL(value);
    if (url.origin === "https://script.google.com" && /^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url.pathname) &&
      !url.search && !url.hash && !url.username && !url.password) return url.href;
  } catch {
    return null;
  }
  return null;
}

function sheetSettings(env, localConfig) {
  if (localConfig.source === "synthetic") return { configured: false };
  const url = env.GLICSENSE_SHEETS_URL;
  const token = env.GLICSENSE_SHEETS_TOKEN;
  if (!url && !token) return { configured: false };
  const endpoint = googleEndpoint(url);
  if (!endpoint || !/^[A-Fa-f0-9]{64}$/.test(token ?? "")) {
    return { configured: true, error: "Configure a URL /exec do Apps Script e a credencial da planilha." };
  }
  if (!localConfig.operatorToken || token === localConfig.operatorToken || token === localConfig.deviceToken) {
    return { configured: true, error: "Configure uma credencial de operador e uma credencial exclusiva para a planilha." };
  }
  return { configured: true, endpoint, token };
}

function createSheetTransport({ endpoint, token }, fetchData = fetch) {
  async function request(action, rows) {
    const signal = AbortSignal.timeout(12_000);
    try {
      let response = await fetchData(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: 1, action, token, rows }),
        redirect: "manual",
        signal,
      });
      if ([302, 303].includes(response.status)) {
        // O ContentService redireciona somente a leitura da resposta.
        const target = new URL(response.headers.get("location"));
        if (target.origin !== "https://script.googleusercontent.com" || target.username || target.password) {
          throw new Error("Redirect inválido");
        }
        response = await fetchData(target, { method: "GET", redirect: "error", signal });
      }
      if (!response.ok) throw new Error("HTTP de sincronização");
      const result = await response.json();
      if (result?.ok === true) return result;
      if (Object.hasOwn(ERRORS, result?.code ?? "")) return { error: ERRORS[result.code] };
    } catch {
      // Erros de provedores podem conter URL, cabeçalhos ou parâmetros.
    }
    return { error: "Sem resposta válida do Google Sheets. O GlicSense tentará novamente." };
  }
  return {
    push: (rows) => request("push", rows),
    pull: () => request("pull"),
  };
}

function validRow(row) {
  return Array.isArray(row) && row.length === FIELDS.length && typeof row[0] === "string" &&
    /^[a-f0-9-]{36}-(?:s|m)-[1-9]\d*$/.test(row[0]) && Number.isSafeInteger(row[1]) && row[1] >= 1 &&
    row.every((cell) => cell == null || Number.isFinite(cell) || (typeof cell === "string" && cell.length <= 100));
}

function spreadsheetUrl(value) {
  const match = typeof value === "string" && /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(value);
  return match ? "https://docs.google.com/spreadsheets/d/" + match[1] + "/edit" : null;
}

module.exports = { FIELDS, MAX_BATCH, MAX_HISTORY, sheetSettings, createSheetTransport, validRow, spreadsheetUrl };
