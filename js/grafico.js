// Gráfico no celular (espelho): formato compacto dos arquivos g/*.json e modelo de comparação com índices.
// Lógica pura (sem rede, sem DOM), compartilhada com a página do celular e testada em tests/grafico.test.mjs.
// A comparação usa as mesmas funções da extensão (bench.js), então os números do celular são os do PC.
import * as C from './calc.js';
import * as BN from './bench.js';

/** Arquivo com os índices (IBOV, SMLL, IFIX, CDI, SPXTR, NDX, FX). Os arquivos dos ativos têm nome em código (ver cifra.mjs `nomeG`). */
export const IDX_FILE = '_indices';

const dayNum = d => Math.round(Date.parse(d + 'T00:00:00Z') / 864e5);
const dayStr = n => new Date(n * 864e5).toISOString().slice(0, 10);

/**
 * Barras [{date, close, adj?, projected?}] (ordem crescente) → colunas: data inicial, dias desde a barra anterior,
 * fechamentos e (se houver) fechamentos ajustados. O gzip faz o resto. Devolve null sem barras.
 */
export function packBars(bars) {
  if (!bars?.length) return null;
  const p = { d0: bars[0].date, d: [], c: [] };
  const withAdj = bars.some(b => b.adj != null);
  if (withAdj) p.a = [];
  const proj = [];
  bars.forEach((b, i) => {
    p.d.push(i ? dayNum(b.date) - dayNum(bars[i - 1].date) : 0);
    p.c.push(b.close);
    if (withAdj) p.a.push(b.adj ?? b.close);
    if (b.projected) proj.push(i);
  });
  if (proj.length) p.pj = proj;
  return p;
}

export function unpackBars(p) {
  if (!p?.d0 || !Array.isArray(p.d) || p.d.length !== p.c?.length) return [];
  let n = dayNum(p.d0);
  const pj = new Set(p.pj || []);
  return p.d.map((dd, i) => {
    n += dd;
    const b = { date: dayStr(n), close: p.c[i] };
    if (p.a) b.adj = p.a[i];
    if (pj.has(i)) b.projected = true;
    return b;
  });
}

// ---------------------------------------------------------------- janelas do gráfico

export const CHART_RANGES = [
  ['1M', d => C.addDays(d, -30)], ['6M', d => C.addMonths(d, -6)],
  ['YTD', d => `${Number(d.slice(0, 4)) - 1}-12-31`], ['1A', d => C.addYears(d, -1)], ['5A', d => C.addYears(d, -5)],
];

/** Pontos do ativo na janela (key: 'close' = preço, 'adj' = retorno total). Mesma regra do gráfico da extensão. */
export function windowPts(series, rangeKey, key) {
  const rng = CHART_RANGES.find(([k]) => k === rangeKey) || CHART_RANGES[3];
  const ref = series?.length ? series[series.length - 1].date : null;
  if (!ref) return [];
  const start = Math.max(0, C.lastIdxOnOrBefore(series, rng[1](ref)));
  return series.slice(start).map(b => ({ date: b.date, value: b[key] }));
}

export const ATIVO_TIP = 'Retorno total do ativo: fechamento ajustado por proventos (Yahoo). O R$ da dica é o fechamento do dia, já ajustado por desdobramentos e bonificações (pode diferir do negociado na época).';

/** Junta o fechamento (`price`, para a dica) aos pontos de retorno total da mesma janela (mesmas datas e ordem). */
export function withPrice(adjPts, closePts) {
  return adjPts.map((p, i) => (closePts[i]?.date === p.date ? { ...p, price: closePts[i].value } : p));
}

// ---------------------------------------------------------------- comparação com índices

/** Índices a comparar com este ativo (null se a classe não tem comparação). `sel`: escolhas salvas por classe. */
export function benchCfg(r, sel = {}) {
  if (!BN.benchSupported(r)) return null;
  return { ck: BN.benchClassKey(r), keys: BN.benchSelected(r, sel), brl: BN.benchInBRL(r) };
}
export const benchLabel = (k, cfg) => BN.BENCH[k].short + ((k === 'SPX' || k === 'NDX') && cfg.brl ? ' (R$)' : '');
export const benchTip = (k, cfg) => BN.BENCH[k].tip + ((k === 'SPX' || k === 'NDX') && cfg.brl ? ' Convertido para reais pelo dólar do dia (o ativo cota em reais).' : '');
/** Chaves de dado necessárias: os índices escolhidos e, se for converter o exterior para reais, o dólar. */
export const benchDataKeys = cfg => [...new Set([...cfg.keys.map(BN.dataKey), ...(cfg.brl && cfg.keys.some(k => k === 'SPX' || k === 'NDX') ? ['FX'] : [])])];

/** [{key, bars}] dos índices escolhidos; `bars`: {chaveDeDado: barras}. Exterior em reais quando o ativo cota em reais. */
export function benchSeries(cfg, bars) {
  return cfg.keys.map(k => {
    let b = bars[BN.dataKey(k)] || null;
    if (b && cfg.brl && (k === 'SPX' || k === 'NDX')) b = bars.FX ? BN.toBRL(b, bars.FX) : null;
    return { key: k, bars: b };
  });
}

/**
 * Linhas do gráfico de comparação (retorno acumulado desde o 1º dia da janela, ativo em retorno total) e avisos.
 * `series`: barras do ativo (close/adj); devolve { lines, problems } com label e tip em cada linha.
 */
export function compareModel(r, series, cfg, bench, rangeKey) {
  const pts = withPrice(windowPts(series, rangeKey, 'adj'), windowPts(series, rangeKey, 'close'));
  const problems = [];
  for (const s of bench) if (!s.bars) problems.push(`${benchLabel(s.key, cfg)}: indisponível`);
  if (pts.length < 2) return { lines: [], problems };
  const { lines, skipped } = BN.compareLines(pts, bench.filter(s => s.bars));
  for (const l of lines) {
    if (l.key === 'ATIVO') Object.assign(l, { label: r.t, tip: ATIVO_TIP });
    else Object.assign(l, { label: benchLabel(l.key, cfg), tip: benchTip(l.key, cfg) });
  }
  for (const s of skipped) problems.push(`${benchLabel(s.key, cfg)}: ${s.why}`);
  return { lines, problems };
}

/**
 * Tabela de retornos (30d, 6M, YTD, 1A, 5A) do ativo em retorno total (`assetTr` = vars.tr da linha) e de cada índice,
 * com a mesma data-base das Variações; diferença em p.p. e "% do CDI". Valores em fração (diff em p.p.).
 */
export function compareTable(assetTr, ref, bench) {
  const per = BN.periodTargets(ref);
  const asset = per.map(p => ({ k: p.k, label: p.label, v: assetTr?.[p.k]?.v ?? null, base: assetTr?.[p.k]?.base ?? null, why: assetTr?.[p.k]?.why || '' }));
  const rows = bench.map(s => {
    if (!s.bars) return { key: s.key, cells: null };
    const br = BN.benchReturns(s.bars, ref);
    return {
      key: s.key,
      cells: per.map((p, i) => {
        const b = br[p.k], a = asset[i].v;
        const both = Number.isFinite(a) && Number.isFinite(b);
        return { k: p.k, v: b, diff: both ? (a - b) * 100 : null, pctCdi: s.key === 'CDI' && both && b > 0 && a >= 0 ? a / b * 100 : null };
      }),
    };
  });
  return { per, asset, rows };
}
