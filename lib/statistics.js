const { CHANNELS } = require("./collection-contract");

function summarize(values, resolution = null) {
  const data = values.filter(Number.isFinite).sort((a, b) => a - b);
  const count = data.length;
  const middle = Math.floor(count / 2);
  const mean = count ? data.reduce((sum, value) => sum + value, 0) / count : null;
  let mode = null;
  if (resolution !== null && count > 1) {
    const bins = new Map();
    for (const value of data) {
      const bin = Math.round(value / resolution);
      bins.set(bin, (bins.get(bin) ?? 0) + 1);
    }
    const maxCount = Math.max(...bins.values());
    const winners = [...bins].filter(([, frequency]) => frequency === maxCount);
    if (maxCount > 1 && winners.length === 1) mode = winners[0][0] * resolution;
  }
  return {
    media: mean,
    mediana: count ? (count % 2 ? data[middle] : (data[middle - 1] + data[middle]) / 2) : null,
    moda: mode,
    resolucao_moda: resolution,
    desvio_padrao: count > 1 ? Math.sqrt(data.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (count - 1)) : null,
    minimo: data[0] ?? null,
    maximo: data.at(-1) ?? null,
    n_validas: count,
    n_descartadas: values.length - count,
  };
}

function summarizeSamples(samples) {
  return Object.entries(CHANNELS).map(([key, [, , integer]]) => ({
    variavel: key,
    ...summarize(samples.map((sample) => sample.amostra_valida ? sample.dados[key] : null), integer ? 1 : null),
  }));
}

module.exports = { summarize, summarizeSamples };
