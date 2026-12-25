// Comparação com índices (IBOV, SMLL, IFIX, CDI, S&P 500, NASDAQ-100). Lógica pura: sem rede, sem DOM.
// Fontes (todas gratuitas e não oficiais, ver sources.js): B3 (IBOV, SMLL, IFIX), Banco Central (CDI),
// Yahoo (S&P 500 retorno total, NASDAQ-100 e o dólar para converter em reais).
import { addDays, addMonths, addYears, lastIdxOnOrBefore, etfKind } from './calc.js';

export const BENCH = {
  IBOV: { label: 'Ibovespa', short: 'IBOV', tip: 'Ibovespa: índice de retorno total da B3 (proventos reinvestidos). Série oficial da B3.' },
  SMLL: { label: 'Small Caps', short: 'SMLL', tip: 'Índice Small Cap (SMLL): retorno total da B3. Série oficial da B3.' },
  IFIX: { label: 'IFIX', short: 'IFIX', tip: 'Índice de Fundos Imobiliários (IFIX): retorno total da B3. Série oficial da B3.' },
  CDI: { label: 'CDI', short: 'CDI', tip: 'CDI acumulado a partir da taxa DI diária (Banco Central, série 12): a taxa de cada dia útil vale até o dia útil seguinte.' },
  SPX: { label: 'S&P 500', short: 'S&P 500', tip: 'S&P 500 em retorno total (^SP500TR, Yahoo).' },
  NDX: { label: 'NASDAQ-100', short: 'NASDAQ-100', tip: 'NASDAQ-100 (^NDX, Yahoo): índice de preço, sem proventos (o Yahoo não tem a versão de retorno total com histórico).' },
};
export const BENCH_KEYS = Object.keys(BENCH);

/** Chave do dado carregado (o S&P 500 sempre em retorno total, porque a comparação é de retorno total). */
export const dataKey = k => (k === 'SPX' ? 'SPXTR' : k);
export const B3_KEYS = new Set(['IBOV', 'SMLL', 'IFIX']);
/** Símbolo do Yahoo: para a cotação ao vivo dos índices da B3 e para as séries dos índices do exterior. */
export const YAHOO_SYM = { IBOV: '^BVSP', SMLL: 'SMLL.SA', IFIX: 'IFIX.SA', SPXTR: '^SP500TR', NDX: '^NDX', FX: 'BRL=X' };

// ---------------------------------------------------------------- padrões por classe

const RE_GLOBAL_ETF = /S&P|SP500|NASDAQ|\bEUA\b|\bUSA\b|GLOBAL|WORLD|MSCI|ACWI|EUROPE|EUROPA/i;

/** Classe para a escolha dos índices: 'acao', 'fii', 'fundo', 'bdr', 'exterior', 'etf-rf', 'etf-rv', 'etf-ext', 'outro'. */
export function benchClassKey(r) {
  if (r?.cls === 'etf') return etfKind(r.name) === 'Renda fixa' ? 'etf-rf' : RE_GLOBAL_ETF.test(String(r.name || '')) ? 'etf-ext' : 'etf-rv';
  return r?.cls;
}
export const BENCH_DEFAULTS = {
  acao: ['IBOV', 'SMLL'],
  fii: ['IFIX', 'CDI'],
  fundo: ['CDI', 'IFIX'],
  bdr: ['SPX', 'NDX'],
  exterior: ['SPX', 'NDX'],
  'etf-rf': ['CDI'],
  'etf-rv': ['IBOV', 'SMLL'],
  'etf-ext': ['SPX', 'NDX'],
  outro: ['IBOV', 'CDI'],
};
/** Futuros, juros e cripto não têm comparação (sem índice que faça sentido ou sem série diária). */
export const benchSupported = r => !!BENCH_DEFAULTS[benchClassKey(r)];
/** Índices escolhidos: o que o usuário marcou para a classe, ou o padrão dela. */
export function benchSelected(r, sel = {}) {
  const ck = benchClassKey(r);
  const mine = Array.isArray(sel[ck]) ? sel[ck].filter(k => BENCH[k]) : null;
  return mine ?? BENCH_DEFAULTS[ck] ?? [];
}
/** Ativo cotado em reais? (BDR e ativos da B3 sim; ticker dos EUA em dólar). Os índices do exterior acompanham a moeda. */
export const benchInBRL = r => (r?.q?.currency ? r.q.currency === 'BRL' : r?.cls !== 'exterior');

// ---------------------------------------------------------------- B3: grade dia × mês por ano

export function decodeB3(b64) {
  const bin = atob(String(b64).replace(/[^A-Za-z0-9+/=]/g, ''));
  return new TextDecoder('utf-8').decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

/**
 * O endpoint GetDownloadPortfolioDay da B3 devolve (em base64) um CSV "Dia;Jan;…;Dez" com o fechamento diário
 * do índice no ano, com células vazias nos dias sem pregão. Devolve [{date, close}] em ordem.
 */
export function parseB3Csv(b64, year) {
  const txt = decodeB3(b64);
  const lines = txt.split(/\r?\n/);
  if (!lines.some(l => /^Dia;Jan;/.test(l))) throw new Error('formato inesperado da B3');
  const out = [];
  for (const ln of lines) {
    const c = ln.split(';');
    if (!/^\d{1,2}$/.test(c[0])) continue;
    for (let m = 1; m <= 12; m++) {
      const s = (c[m] || '').trim();
      if (!s) continue;
      const v = Number(s.replace(/\./g, '').replace(',', '.'));
      if (!(v > 0)) continue;
      const date = `${year}-${String(m).padStart(2, '0')}-${String(Number(c[0])).padStart(2, '0')}`;
      const back = new Date(date + 'T12:00:00Z');
      if (Number.isNaN(back.getTime()) || back.toISOString().slice(0, 10) !== date) continue; // dia que não existe no mês
      out.push({ date, close: v });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** Junta duas listas de barras {date, close}; a segunda vale em datas repetidas. */
export function mergeByDate(a, b) {
  const m = new Map((a || []).map(x => [x.date, x]));
  for (const x of b || []) m.set(x.date, x);
  return [...m.values()].sort((x, y) => (x.date < y.date ? -1 : 1));
}

// ---------------------------------------------------------------- CDI (Banco Central, série 12)

/** [{data:'dd/mm/aaaa', valor:'0.050788'}] (% ao dia) → [{date, v}] com v em fração. */
export function parseBcbRates(json) {
  if (!Array.isArray(json)) throw new Error('resposta do Banco Central sem lista');
  const m = new Map();
  for (const x of json) {
    const mt = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(x?.data || ''));
    const v = Number(x?.valor);
    if (mt && Number.isFinite(v) && v >= 0) m.set(`${mt[3]}-${mt[2]}-${mt[1]}`, v / 100);
  }
  if (!m.size) throw new Error('Banco Central sem taxas');
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, v]) => ({ date, v }));
}

function nextBizDay(iso) {
  let d = addDays(iso, 1);
  for (;;) { const wd = new Date(d + 'T12:00:00Z').getUTCDay(); if (wd !== 0 && wd !== 6) return d; d = addDays(d, 1); }
}

/**
 * Índice acumulado do CDI. A taxa DI do dia t vale de t até o dia útil seguinte, então o índice em t soma as
 * taxas dos dias anteriores a t. A última taxa publicada gera uma barra no dia útil seguinte (`projected`), que é
 * o dia de hoje de manhã: a taxa de hoje só sai à noite, mas o índice de hoje depende só da de ontem.
 */
export function cdiBars(rates) {
  const out = [];
  let idx = 1;
  for (const r of rates || []) { out.push({ date: r.date, close: idx }); idx *= 1 + r.v; }
  if (out.length) out.push({ date: nextBizDay(out[out.length - 1].date), close: idx, projected: true });
  return out;
}

// ---------------------------------------------------------------- séries

export const valueAt = (bars, date) => { const i = lastIdxOnOrBefore(bars || [], date); return i >= 0 ? bars[i].close : null; };

/** Converte um índice em dólar para reais: fechamento × dólar do mesmo dia (ou do último dia anterior). */
export function toBRL(bars, fxBars) {
  const out = [];
  for (const b of bars || []) {
    const fx = valueAt(fxBars, b.date);
    if (fx > 0) out.push({ ...b, close: b.close * fx });
  }
  return out;
}

/**
 * Retorno acumulado desde o 1º ponto do ativo, para o ativo e cada índice (índice na data do ponto = último valor até ela).
 * assetPts: [{date, value}]; benches: [{key, bars}]. Índice sem histórico que alcance o início da janela vai para `skipped`.
 */
export function compareLines(assetPts, benches) {
  const d0 = assetPts[0].date, a0 = assetPts[0].value;
  // `price` (opcional): fechamento do ativo na data, só para a dica do gráfico
  const lines = [{ key: 'ATIVO', points: assetPts.map(p => ({ date: p.date, value: p.value / a0 - 1, ...(Number.isFinite(p.price) ? { price: p.price } : {}) })) }];
  const skipped = [];
  for (const b of benches) {
    if (!b.bars?.length) { skipped.push({ key: b.key, why: 'sem dados' }); continue; }
    if (b.bars[0].date > d0) { skipped.push({ key: b.key, why: `histórico começa em ${b.bars[0].date.split('-').reverse().join('/')}` }); continue; }
    const base = valueAt(b.bars, d0);
    if (!(base > 0)) { skipped.push({ key: b.key, why: 'sem valor na data inicial' }); continue; }
    lines.push({ key: b.key, points: assetPts.map(p => { const v = valueAt(b.bars, p.date); return { date: p.date, value: v > 0 ? v / base - 1 : null }; }) });
  }
  return { lines, skipped };
}

/** Datas-alvo dos períodos da tabela, as mesmas bases das Variações (corridas, YTD = último fechamento do ano anterior). */
export function periodTargets(ref) {
  return [
    { k: 'd30', label: '30d', target: addDays(ref, -30) },
    { k: 'm6', label: '6M', target: addMonths(ref, -6) },
    { k: 'ytd', label: 'YTD', target: `${Number(ref.slice(0, 4)) - 1}-12-31` },
    { k: 'y1', label: '1A', target: addYears(ref, -1) },
    { k: 'y5', label: '5A', target: addYears(ref, -5) },
  ];
}

/** Retorno do índice em cada período até `ref`; null se o histórico não alcança a data-base. */
export function benchReturns(bars, ref) {
  const out = {};
  const end = valueAt(bars, ref);
  for (const p of periodTargets(ref)) {
    if (!bars?.length || bars[0].date > p.target || !(end > 0)) { out[p.k] = null; continue; }
    const b = valueAt(bars, p.target);
    out[p.k] = b > 0 ? end / b - 1 : null;
  }
  return out;
}
