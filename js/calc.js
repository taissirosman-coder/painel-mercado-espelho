// Motor de cálculo puro (sem rede, sem DOM). Usado pela página e pelos testes.
// Convenções:
//  - Datas no fuso da B3 (America/Sao_Paulo), formato 'AAAA-MM-DD'.
//  - Variações em fração (0.0123 = +1,23%). DY em % (8.14 = 8,14%).

export const TZ = 'America/Sao_Paulo';
const _fmtDate = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const _fmtParts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** ms -> 'AAAA-MM-DD' no fuso da B3 */
export function brDate(ms) { return _fmtDate.format(new Date(ms)); }
/** ms -> 'AAAA-MM-DD' em UTC (cripto fecha o dia à meia-noite UTC, 21h de Brasília) */
export const utcDate = ms => new Date(ms).toISOString().slice(0, 10);
/** Data da cotação no calendário do próprio ativo (cripto em UTC; o resto no fuso da B3). */
export const quoteDate = q => q?.type === 'CRYPTOCURRENCY' ? utcDate(q.time) : brDate(q.time);

/** ms -> {wd:0..6 (dom=0), minutes: minutos desde 00:00} no fuso da B3 */
export function brClock(ms) {
  const parts = Object.fromEntries(_fmtParts.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return { wd, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function addDays(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Soma meses; se o dia não existe no mês de destino, usa o último dia (31/08 - 6M = 28/02 ou 29/02). */
export function addMonths(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const tm = m - 1 + n;
  const ty = y + Math.floor(tm / 12);
  const mm = ((tm % 12) + 12) % 12;
  const last = new Date(Date.UTC(ty, mm + 1, 0)).getUTCDate();
  return `${ty}-${String(mm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}
export const addYears = (iso, n) => addMonths(iso, 12 * n);

const isPos = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
const r4 = v => Math.round(v * 1e4) / 1e4;
const r6 = v => Math.round(v * 1e6) / 1e6;

// ---------------------------------------------------------------- Yahoo

/** Converte a resposta do endpoint v8/finance/chart em estrutura limpa. Lança erro se não houver dados. */
export function parseYahooChart(json) {
  const res = json?.chart?.result?.[0];
  if (!res) {
    const e = json?.chart?.error;
    const err = new Error(e?.description || 'Sem dados no Yahoo');
    err.code = e?.code || 'NO_DATA';
    throw err;
  }
  const ts = res.timestamp || [];
  // Data de cada barra: B3, índices e futuros no fuso da B3 (conferido); cripto em UTC (barras às 00h UTC,
  // sem horário de verão); câmbio pela data de Londres (barras à meia-noite local; +12 h cobre o verão).
  const type = res.meta?.instrumentType;
  const dateOf = type === 'CRYPTOCURRENCY' ? utcDate : type === 'CURRENCY' ? (ms => utcDate(ms + 12 * 3600e3)) : brDate;
  const q = res.indicators?.quote?.[0] || {};
  const a = res.indicators?.adjclose?.[0]?.adjclose || [];
  const byDate = new Map();
  const nullDates = []; // pregões que o Yahoo lista mas sem fechamento (ver fillPrevGap)
  for (let i = 0; i < ts.length; i++) {
    const c = q.close?.[i];
    if (!isPos(c)) { nullDates.push(dateOf(ts[i] * 1000)); continue; } // remove barras sem negócio / nulas
    const adj = isPos(a[i]) ? a[i] : null;
    const d = dateOf(ts[i] * 1000);
    byDate.set(d, { date: d, close: type === 'CRYPTOCURRENCY' ? r6(c) : r4(c), adj: adj == null ? null : r6(adj) });
  }
  const bars = fillAdj([...byDate.values()].sort((x, y) => x.date < y.date ? -1 : 1));
  const divs = Object.values(res.events?.dividends || {})
    .filter(d => isPos(d.amount))
    .map(d => ({ date: dateOf(d.date * 1000), amount: r6(d.amount) }))
    .sort((x, y) => x.date < y.date ? -1 : 1);
  const splits = Object.values(res.events?.splits || {})
    .map(s => ({ date: dateOf(s.date * 1000), ratio: s.splitRatio || `${s.numerator}:${s.denominator}` }))
    .sort((x, y) => x.date < y.date ? -1 : 1);
  const m = res.meta || {};
  const meta = {
    symbol: m.symbol,
    price: num(m.regularMarketPrice),
    time: m.regularMarketTime ? m.regularMarketTime * 1000 : null,
    changePct: num(m.regularMarketChangePercent),
    prevClose: num(m.chartPreviousClose),
    currency: m.currency || null,
    name: m.longName || m.shortName || null,
    shortName: m.shortName || null,
    type: m.instrumentType || null,
    regularStart: m.currentTradingPeriod?.regular?.start ? m.currentTradingPeriod.regular.start * 1000 : null,
    regularEnd: m.currentTradingPeriod?.regular?.end ? m.currentTradingPeriod.regular.end * 1000 : null,
    firstTradeDate: m.firstTradeDate ? m.firstTradeDate * 1000 : null,
    nullDates: [...new Set(nullDates)].filter(d => !byDate.has(d)).sort().slice(-10),
  };
  return { meta, bars, divs, splits };
}

/**
 * Preenche adj ausente com a razão adj/close da barra válida mais próxima À FRENTE (o ajuste de uma barra
 * depende só dos eventos posteriores a ela). Barras no fim da série, sem nenhuma válida à frente, recebem
 * fator 1: a barra mais recente nunca é ajustada. (Usar o fator da barra anterior erraria o retorno total
 * do dia em que o provento fica ex.)
 */
export function fillAdj(bars) {
  let k = 1;
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i].adj != null) k = bars[i].adj / bars[i].close;
    else bars[i] = { ...bars[i], adj: r6(bars[i].close * k), adjFilled: true };
  }
  return bars;
}

// ---------------------------------------------------------------- Qualidade do histórico do Yahoo

const JUMP = 3; // fator: preço multiplicado ou dividido por mais de 3 de uma barra para a outra
const nearEvent = (date, splits, days) => (splits || []).some(s => Math.abs(Date.parse(s.date) - Date.parse(date)) <= days * 864e5);

/**
 * Remove trechos curtos de dado errado: o preço salta por um fator > 3 sem desdobramento/grupamento
 * registrado e VOLTA ao nível anterior (±50%) em até `maxRun` barras. Caso real: XPML11 registrada a
 * R$ 1,07 de 14 a 16/01/2026 (preço real ~R$ 110). Um salto que não volta não é removido (ver findJumps).
 */
export function cleanGlitches(bars, splits, { maxRun = 10, eventDays = 3 } = {}) {
  const out = [], removed = [];
  let i = 0;
  while (i < bars.length) {
    const prev = out[out.length - 1];
    if (prev) {
      const r = bars[i].close / prev.close;
      if ((r > JUMP || r < 1 / JUMP) && !nearEvent(bars[i].date, splits, eventDays)) {
        let j = i;
        while (j < bars.length && j - i < maxRun) {
          const rr = bars[j].close / prev.close;
          if (rr <= 1.5 && rr >= 1 / 1.5) break;
          j++;
        }
        if (j < bars.length && j - i < maxRun) {
          for (let k = i; k < j; k++) removed.push(bars[k]);
          i = j;
          continue;
        }
      }
    }
    out.push(bars[i]);
    i++;
  }
  return { bars: out, removed };
}

/**
 * Saltos atípicos que não voltam (fator > 3 entre barras seguidas, sem evento registrado). Podem ser
 * ajuste faltando no Yahoo (RADL3 em 06/2000; B3SA3 em 05/2011) ou movimento real (Americanas em
 * 01/2023), então não são corrigidos: viram aviso nas variações cuja base é anterior ao salto.
 */
export function findJumps(bars, splits, eventDays = 3) {
  const jumps = [];
  for (let i = 1; i < bars.length; i++) {
    const r = bars[i].close / bars[i - 1].close;
    if ((r > JUMP || r < 1 / JUMP) && !nearEvent(bars[i].date, splits, eventDays)) {
      jumps.push({ date: bars[i].date, prevDate: bars[i - 1].date, from: bars[i - 1].close, to: bars[i].close });
    }
  }
  return jumps;
}

/** Junta barras recentes (busca leve) ao histórico longo. Barras da mesma data são substituídas. */
export function mergeBars(histBars, recentBars) {
  const map = new Map(histBars.map(b => [b.date, b]));
  for (const b of recentBars) map.set(b.date, b);
  return [...map.values()].sort((x, y) => x.date < y.date ? -1 : 1);
}

/** Há provento/desdobramento no dado recente que o histórico ainda não conhece? (então o ajuste mudou → rebaixar histórico) */
export function hasNewEvents(hist, recent) {
  const key = e => `${e.date}|${e.amount ?? e.ratio}`;
  const known = new Set([...(hist.divs || []), ...(hist.splits || [])].map(key));
  const lastHist = hist.bars?.length ? hist.bars[hist.bars.length - 1].date : '0000-00-00';
  const firstRecent = recent.bars?.length ? recent.bars[0].date : '9999-99-99';
  return [...(recent.divs || []), ...(recent.splits || [])]
    .some(e => e.date >= firstRecent && !known.has(key(e)) && e.date >= addDays(lastHist, -10));
}

/**
 * Série final: histórico + preço corrente. Se a última barra é do mesmo dia da cotação, o fechamento
 * dela é trocado pelo preço corrente (mantendo o fator de ajuste da barra).
 */
export function buildSeries(bars, quote) {
  const out = bars.slice();
  if (!quote || !isPos(quote.price) || !quote.time) return out;
  const qd = quoteDate(quote);
  const last = out[out.length - 1];
  if (last && last.date === qd) {
    const k = last.adj ? last.adj / last.close : 1;
    out[out.length - 1] = { date: qd, close: quote.price, adj: r6(quote.price * k) };
  } else if (!last || qd > last.date) {
    out.push({ date: qd, close: quote.price, adj: quote.price });
  }
  return out;
}

// Preço e variação saem do mesmo instantâneo do Yahoo (variação com 3 casas): se a série concorda, a diferença é ~0.
// Só se chega aqui com pregões nulos no meio, então 0,05 p.p. já separa "papel sem negócio" de "fechamento faltando".
const GAP_TOL = 0.0005;

/**
 * Yahoo às vezes lista o pregão com fechamento nulo (18 e 21/12/2026: todos os ETFs da lista). A barra é
 * descartada e o Dia sairia contra um fechamento de dias atrás (BOVA11: −0,02% em vez de −1,42%).
 * Quando o Dia da série diverge do regularMarketChangePercent do próprio Yahoo (> 0,05 p.p.) e há pregões
 * nulos entre a barra anterior e a atual (`q.nullDates`), o fechamento do pregão anterior é reconstruído da
 * cotação: preço ÷ (1 + variação do Yahoo). Os outros pregões nulos entram como lacunas em `seriesVar`, para
 * o 5d contar 5 pregões de verdade (sem fechamento, o período sai vazio em vez de errado).
 * Não se aplica com provento/desdobramento de data ex hoje (`eventDates`): nesse dia o Yahoo desconta o
 * provento da variação (PETR4 em 22/12/2026: Yahoo +0,53% × fechamento contra fechamento −1,97%, que o
 * TradingView confirma), e essa variação não é "fechamento contra fechamento".
 * Devolve null se não houver divergência ou não der para explicá-la. `series` (gráfico) ganha só a barra
 * reconstruída; `seriesVar` (variações) também as lacunas.
 */
export function fillPrevGap(series, q, eventDates = []) {
  const L = series.length - 1;
  if (L < 1 || !q || !Number.isFinite(q.changePct)) return null;
  const last = series[L], prev = series[L - 1];
  if (last.carried || last.date !== quoteDate(q)) return null;
  if (eventDates.includes(last.date)) return null;
  const yh = q.changePct / 100;
  if (!(yh > -0.99) || Math.abs(last.close / prev.close - 1 - yh) <= GAP_TOL) return null;
  const miss = [...new Set(q.nullDates || [])].filter(d => d > prev.date && d < last.date).sort();
  if (!miss.length) return null;
  const date = miss[miss.length - 1];
  const close = r4(last.close / (1 + yh));
  const k = prev.adj != null && prev.close ? prev.adj / prev.close : 1; // fator de proventos da barra anterior
  const synth = { date, close, adj: r6(close * k), synthetic: true };
  const head = series.slice(0, L);
  return {
    series: [...head, synth, last],
    seriesVar: [...head, ...miss.slice(0, -1).map(d => ({ date: d, close: null, adj: null, missing: true })), synth, last],
    gap: { missing: miss, base: date, baseValue: close, yahooPct: q.changePct },
  };
}

// Data ex ainda não registrada no Yahoo: a variação dele precisa superar a do fechamento contra fechamento em 0,5 p.p.
// (provento de FII passa disso) e o ajuste implícito não pode passar de 35% do fechamento anterior.
const EX_TOL = 0.005, EX_MAX = 0.35;

/**
 * Data ex de provento (ou bonificação/desdobramento) que o Yahoo ainda não listou nos eventos. O fechamento anterior da
 * série continua sem ajuste (o Preço mostra a queda real e o TradingView concorda), mas a `regularMarketChangePercent` do
 * Yahoo já vem contra o fechamento anterior ajustado. Sem corrigir, o Retorno total trata o provento como queda de preço:
 * CEAB3 em 23/12/2026 (JCP, data ex hoje) saiu −10,63% quando o Yahoo informava −1,77%.
 * Conferido: fechamento de 22/12 R$ 7,90, cotação R$ 7,07, variação −1,7742% → base R$ 7,1978 = 7,90 − 0,7022, que é o JCP
 * líquido por ação divulgado pela C&A (R$ 0,70221512; bruto R$ 0,85116984).
 * Só vale com cotação do próprio pregão, sem evento registrado nessa data e sem a reconstrução de `fillPrevGap`.
 * Devolve { k (fator a aplicar no `adj` das barras anteriores), base, amount, yahooPct, ccPct, date } ou null.
 * É estimativa: usa o ajuste que o Yahoo já embute na variação. Quando o Yahoo listar o evento, o dado dele passa a valer.
 */
export function inferPendingEx(series, q, eventDates = []) {
  const L = series.length - 1;
  if (L < 1 || !q || !Number.isFinite(q.changePct) || !(q.price > 0)) return null;
  const last = series[L], prev = series[L - 1];
  if (last.carried || last.synthetic || prev.missing || !(prev.close > 0) || !(last.close > 0)) return null;
  if (last.date !== quoteDate(q) || eventDates.includes(last.date)) return null;
  const yh = q.changePct / 100;
  if (!(yh > -0.99)) return null;
  const cc = last.close / prev.close - 1;
  if (!(yh - cc > EX_TOL)) return null; // só quando o Yahoo informa MENOS queda: é o que um provento faz
  const base = last.close / (1 + yh), k = base / prev.close;
  if (!(k > 0) || 1 - k > EX_MAX) return null;
  return { k, base: r4(base), amount: r4(prev.close - base), yahooPct: q.changePct, ccPct: cc * 100, date: last.date };
}

/**
 * Série intradiária do Yahoo (range=1d/5d, interval=5m/15m), para o gráfico do detalhe: pontos {t (ms),
 * value} sem os nulos e o fechamento anterior ao período (chartPreviousClose), que é a base do Dia no
 * 1D e a dos 5 pregões no 5D (conferido em 24/11/2026: PETR4 5D começa em 17/11, base = fechamento de 16/11).
 */
export function parseYahooIntraday(json) {
  const res = json?.chart?.result?.[0];
  if (!res) { const e = new Error(json?.chart?.error?.description || 'sem dados'); e.code = json?.chart?.error?.code || 'NO_DATA'; throw e; }
  const ts = res.timestamp || [], c = res.indicators?.quote?.[0]?.close || [];
  const pts = [];
  for (let i = 0; i < ts.length; i++) if (Number.isFinite(c[i])) pts.push({ t: ts[i] * 1000, value: c[i] });
  return { pts, prevClose: res.meta?.chartPreviousClose ?? res.meta?.previousClose ?? null };
}

/** Último índice com data <= alvo (busca binária). -1 se nenhum. */
export function lastIdxOnOrBefore(bars, target) {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].date <= target) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

export const PERIODS = [
  { key: 'dia', label: 'Dia' },
  { key: 'd5', label: '5d' },
  { key: 'd30', label: '30d' },
  { key: 'm6', label: '6M' },
  { key: 'ytd', label: 'YTD' },
  { key: 'y1', label: '1A' },
  { key: 'y5', label: '5A' },
  { key: 'ini', label: 'Início' },
];

/**
 * Colunas de variação da lista, na ordem e com a visibilidade escolhidas pelo usuário (`settings.cols` = [{key, on}]).
 * Chave desconhecida ou repetida sai; período que não está na escolha entra no fim, visível (nada some sem querer).
 */
export function periodCols(cfg) {
  const known = new Map(PERIODS.map(p => [p.key, p]));
  const out = [], seen = new Set();
  for (const c of Array.isArray(cfg) ? cfg : []) {
    const k = c?.key;
    if (known.has(k) && !seen.has(k)) { seen.add(k); out.push({ ...known.get(k), on: c.on !== false }); }
  }
  for (const p of PERIODS) if (!seen.has(p.key)) out.push({ ...p, on: true });
  return out;
}
export const visiblePeriods = cfg => periodCols(cfg).filter(c => c.on);

/**
 * Variações conforme definições combinadas:
 *  Dia: vs fechamento do pregão anterior | 5d: vs 5 pregões atrás
 *  30d, 6M, 1A, 5A: vs último fechamento com data <= (data de referência − período), datas corridas
 *  YTD: vs último fechamento do ano anterior
 *  Início: vs fechamento do primeiro pregão disponível no Yahoo (`inception`, buscado à parte; para papéis
 *  antigos o Yahoo começa em 2000, então não é necessariamente o IPO)
 * mode: 'price' (fechamento ajustado só por desdobramentos/bonificações) | 'tr' (também por proventos)
 */
export function computeVariations(series, mode = 'price', inception = null) {
  const key = mode === 'tr' ? 'adj' : 'close';
  const L = series.length - 1;
  const out = { refDate: L >= 0 ? series[L].date : null, firstDate: series[0]?.date ?? null };
  if (L < 0) { for (const p of PERIODS) out[p.key] = { v: null, base: null, why: 'sem histórico' }; return out; }
  const cur = series[L][key];
  const ref = series[L].date;
  const mk = (i, why) => {
    if (series[i]?.missing) return { v: null, base: null, why: `Yahoo sem o fechamento de ${series[i].date.slice(8)}/${series[i].date.slice(5, 7)}` };
    if (i < 0 || !series[i] || !isPos(series[i][key])) return { v: null, base: null, why: why || 'histórico insuficiente' };
    return { v: cur / series[i][key] - 1, base: series[i].date, baseValue: series[i][key] };
  };
  const at = target => {
    if (series[0].date > target) return { v: null, base: null, why: `histórico desde ${series[0].date}` };
    let i = lastIdxOnOrBefore(series, target);
    while (i > 0 && series[i].missing) i--; // pregão sem fechamento no Yahoo: usa o último fechamento anterior
    return mk(i);
  };
  out.dia = mk(L - 1);
  out.d5 = mk(L - 5);
  out.d30 = at(addDays(ref, -30));
  out.m6 = at(addMonths(ref, -6));
  out.ytd = at(`${Number(ref.slice(0, 4)) - 1}-12-31`);
  out.y1 = at(addYears(ref, -1));
  out.y5 = at(addYears(ref, -5));
  // Início: barra do primeiro pregão (consulta própria) ou, se a série já começa nele, a primeira barra
  const first = inception && isPos(inception[key]) && inception.date <= series[0].date ? inception : null;
  out.ini = first
    ? { v: cur / first[key] - 1, base: first.date, baseValue: first[key] }
    : { v: null, base: null, why: 'primeiro pregão ainda não carregado' };
  return out;
}

/** DY (%) pelos proventos com data-ex nos 365 dias até a data de referência. */
export function dyFromDivs(divs, refDate, price) {
  if (!isPos(price) || !refDate) return { dy: null, sum: 0, items: [] };
  const start = addDays(refDate, -365);
  const items = (divs || []).filter(d => d.date > start && d.date <= refDate);
  const sum = items.reduce((a, d) => a + d.amount, 0);
  return { dy: sum / price * 100, sum: r6(sum), items };
}

// ---------------------------------------------------------------- Setor

export function median(xs) {
  const a = xs.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Normaliza linhas do Status Invest (ações/BDRs: categoria 1/4; FIIs: categoria 2). */
export function normalizeSI(list, kind) {
  return (list || []).filter(x => x && x.ticker).map(x => ({
    ticker: String(x.ticker).toUpperCase(),
    companyId: x.companyid ?? x.ticker,
    name: x.companyname || null,
    price: num(x.price),
    pl: kind === 'fii' ? null : num(x.p_l),
    pvp: num(x.p_vp),
    dy: num(x.dy),
    liq: num(x.liquidezmediadiaria) ?? 0,
    seg: (kind === 'fii' ? x.segment : x.segmentname) || null,
    sub: x.subsectorname || null,
    sec: x.sectorname || null,
    vpa: num(x.vpa ?? x.valorpatrimonialcota),
    lpa: num(x.lpa),
  }));
}

export const PEER_CFG = {
  acao: { minLiq: 1_000_000, minPeers: 5, skip: [] },
  fii: { minLiq: 500_000, minPeers: 5, skip: ['Indefinido', 'Outros'] },
  bdr: { minLiq: 100_000, minPeers: 5, skip: [] },
};

function dedupeByCompany(rows) {
  const best = new Map();
  for (const r of rows) {
    const cur = best.get(r.companyId);
    if (!cur || r.liq > cur.liq) best.set(r.companyId, r);
  }
  return [...best.values()];
}

export function groupStats(rows) {
  const pl = rows.filter(r => isPos(r.pl)).map(r => r.pl);
  const pvp = rows.filter(r => isPos(r.pvp)).map(r => r.pvp);
  const dy = rows.filter(r => typeof r.dy === 'number' && Number.isFinite(r.dy) && r.dy >= 0).map(r => r.dy);
  return { n: rows.length, pl: median(pl), nPl: pl.length, pvp: median(pvp), nPvp: pvp.length, dy: median(dy), nDy: dy.length };
}

/**
 * Grupo de pares: segmento da B3 → se tiver menos de minPeers empresas líquidas, sobe para subsetor → setor.
 * Liquidez mínima e 1 ticker por empresa (o mais líquido), para ON/PN/unit não contarem em dobro.
 */
export function peerGroup(universe, ticker, cfg) {
  const me = universe.find(x => x.ticker === ticker);
  if (!me) return null;
  const liquid = dedupeByCompany(universe.filter(x => x.liq >= cfg.minLiq));
  const levels = [['seg', 'segmento'], ['sub', 'subsetor'], ['sec', 'setor']];
  for (const [lv, label] of levels) {
    const name = me[lv];
    if (!name || cfg.skip.includes(name)) continue;
    const peers = liquid.filter(x => x[lv] === name);
    if (peers.length >= cfg.minPeers) {
      return { level: lv, levelLabel: label, name, peers: peers.sort((a, b) => b.liq - a.liq), ...groupStats(peers), me };
    }
  }
  return { level: null, levelLabel: null, name: me.seg || me.sub || me.sec, peers: [], n: 0, pl: null, pvp: null, dy: null, me };
}

/** Prêmio/desconto relativo (P/L, P/VP): valor/mediana − 1. */
export function premium(v, med) { return (isPos(v) && isPos(med)) ? v / med - 1 : null; }

/**
 * Retrato do Status Invest (espelho do celular, onde o Status Invest bloqueia o servidor) levado ao preço
 * atual. Ações e FIIs: P/L e P/VP escalam com o preço e o DY com o inverso (lucro, patrimônio e proventos
 * fixos desde o retrato), o que reproduz a conta da própria fonte. BDRs ficam como no retrato: o lucro é
 * da empresa lá fora, em dólar, e o preço do BDR também mexe com o câmbio.
 */
export function repriceSI(row, price, cls) {
  if (!row || cls === 'bdr' || !isPos(row.price) || !isPos(price)) return row;
  const k = price / row.price;
  const sc = v => (typeof v === 'number' && Number.isFinite(v)) ? v * k : v;
  return { ...row, pl: sc(row.pl), pvp: sc(row.pvp), dy: (typeof row.dy === 'number' && Number.isFinite(row.dy)) ? row.dy / k : row.dy, price, repriced: true };
}

// ---------------------------------------------------------------- Futuros de índices (pedido do usuário, 18/11/2026)

/**
 * Futuros acompanhados. EUA: série contínua do vencimento mais próximo no Yahoo (=F), com histórico diário,
 * então passam pelo mesmo motor das ações (fechamento contra fechamento; sem ajuste de rolagem).
 * Brasil (WIN/IND): o Yahoo não tem; preço do contrato vigente e variações da série contínua do
 * TradingView (WIN1!/IND1!), na convenção dele (base na abertura), escolha do usuário em 18/11/2026.
 */
export const FUTURES = {
  WIN: { src: 'tv', prefix: 'WIN', cont: 'BMFBOVESPA:WIN1!', name: 'Ibovespa mini futuro', region: 'Brasil', dec: 0 },
  IND: { src: 'tv', prefix: 'IND', cont: 'BMFBOVESPA:IND1!', name: 'Ibovespa futuro (contrato cheio)', region: 'Brasil', dec: 0 },
  // Dólar futuro (pedido do usuário, 24/11/2026): vencimento mensal, 1º dia útil do mês; preço em pontos (R$ por US$ 1.000)
  WDO: { src: 'tv', prefix: 'WDO', cont: 'BMFBOVESPA:WDO1!', name: 'Dólar futuro (mini)', region: 'Brasil', group: 'Dólar B3', monthly: true, dec: 1 },
  DOL: { src: 'tv', prefix: 'DOL', cont: 'BMFBOVESPA:DOL1!', name: 'Dólar futuro (contrato cheio)', region: 'Brasil', group: 'Dólar B3', monthly: true, dec: 1 },
  'ES=F': { src: 'yahoo', name: 'S&P 500 futuro (E-mini)', region: 'EUA', dec: 2 },
  'NQ=F': { src: 'yahoo', name: 'Nasdaq 100 futuro (E-mini)', region: 'EUA', dec: 2 },
  'YM=F': { src: 'yahoo', name: 'Dow Jones futuro (mini)', region: 'EUA', dec: 0 },
  'RTY=F': { src: 'yahoo', name: 'Russell 2000 futuro (E-mini)', region: 'EUA', dec: 2 },
  // Ouro (pedido do usuário, 24/11/2026): COMEX pelo Yahoo, em US$ por onça; a B3 não tem o contrato no TradingView
  'GC=F': { src: 'yahoo', name: 'Ouro futuro (COMEX)', region: 'EUA', group: 'Commodities', ccy: 'US$', unit: '/oz', dec: 2 },
};

/**
 * O que o usuário digita → chave do futuro. WIN, WINZ26, WINZ2026, WIN1!, WIN$ → WIN (sempre o contrato
 * vigente, que rola sozinho no vencimento); ES, ES=F, ES1! → ES=F. Outra coisa → null.
 */
export function normalizeFuture(input) {
  const s = String(input || '').toUpperCase().trim();
  if (/^D[OÓ]LAR(FUT(URO)?)?$/.test(s)) return 'WDO';   // "dólar" → dólar futuro mini
  if (/^OURO(FUT(URO)?)?$/.test(s)) return 'GC=F';      // "ouro" → ouro futuro da COMEX
  let m = s.match(/^(WIN|IND|WDO|DOL)(?:[FGHJKMNQUVXZ]\d{2}(?:\d{2})?|1!?|\$|\$N)?$/);
  if (m) return m[1];
  m = s.match(/^(ES|NQ|YM|RTY|GC)(?:=F|1!?)?$/);
  return m ? `${m[1]}=F` : null;
}

const B3_MONTHS = { 2: 'G', 4: 'J', 6: 'M', 8: 'Q', 10: 'V', 12: 'Z' };
/** Vencimento B3 dos futuros de Ibovespa: quarta-feira mais próxima do dia 15 (conferido com o TV em 7 contratos). */
export function b3IndexExpiry(year, month) {
  const d15 = new Date(Date.UTC(year, month - 1, 15));
  const off = ((3 - d15.getUTCDay()) + 7) % 7; // dias até a próxima quarta
  const day = off <= 3 ? 15 + off : 15 + off - 7;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
/** Contrato vigente (meses pares; vence no dia do vencimento, então até ele inclusive). */
export function b3FrontContract(prefix, nowMs = Date.now()) {
  const today = brDate(nowMs);
  let [y, m] = today.split('-').map(Number);
  for (let i = 0; i < 14; i++, m++) {
    if (m > 12) { m = 1; y++; }
    if (!B3_MONTHS[m]) continue;
    const exp = b3IndexExpiry(y, m);
    if (exp >= today) return { code: `${prefix}${B3_MONTHS[m]}${String(y).slice(2)}`, tvCode: `${prefix}${B3_MONTHS[m]}${y}`, expiry: exp };
  }
  return null;
}

const MONTH_CODE = 'FGHJKMNQUVXZ';
// feriados nacionais de data fixa que podem cair no começo do mês (1º dia útil do vencimento do dólar)
const FIXED_HOLIDAYS = new Set(['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-25']);
/** 1º dia útil do mês (aproximado: ignora feriados móveis, como o Carnaval; a data do TradingView vale mais). */
export function firstBizDay(year, month) {
  for (let d = 1; d <= 7; d++) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const wd = new Date(iso + 'T12:00:00Z').getUTCDay();
    if (wd !== 0 && wd !== 6 && !FIXED_HOLIDAYS.has(iso.slice(5))) return iso;
  }
  return null;
}
/**
 * Contrato vigente do dólar futuro (WDO/DOL): vence no 1º dia útil do mês e é negociado até o dia útil
 * anterior, então vale o 1º mês cujo vencimento é depois de hoje. Conferido com o TradingView em
 * 24/11/2026: WDOZ2026 vence 01/12/2026 e WDOF2027 vence 04/01/2027.
 */
export function b3MonthlyFront(prefix, nowMs = Date.now()) {
  const today = brDate(nowMs);
  let [y, m] = today.split('-').map(Number);
  for (let i = 0; i < 3; i++, m++) {
    if (m > 12) { m = 1; y++; }
    const exp = firstBizDay(y, m);
    if (exp > today) return { code: `${prefix}${MONTH_CODE[m - 1]}${String(y).slice(2)}`, tvCode: `${prefix}${MONTH_CODE[m - 1]}${y}`, expiry: exp };
  }
  return null;
}

const TV_PERF = { d5: 'Perf.W', d30: 'Perf.1M', m6: 'Perf.6M', ytd: 'Perf.YTD', y1: 'Perf.Y', y5: 'Perf.5Y', ini: 'Perf.All' };
/**
 * Linha de um futuro da B3 a partir do TradingView (sem histórico diário). Mesmo formato das demais linhas.
 *  cont: série contínua (variações); contract: contrato vigente (preço, vencimento).
 */
export function buildTvFutureRow({ t, fut, cont, contract, at = null, error = null }) {
  const price = contract?.close ?? cont?.close ?? null;
  const vars = {};
  for (const mode of ['price', 'tr']) {
    const v = {};
    const chg = contract?.change ?? cont?.change;
    v.dia = typeof chg === 'number' ? { v: chg / 100, base: null, tv: 'dia' } : { v: null, why: 'sem dado no TradingView' };
    for (const [k, col] of Object.entries(TV_PERF)) {
      const x = cont?.[col];
      v[k] = typeof x === 'number' && Number.isFinite(x) ? { v: x / 100, base: null, tv: 'periodo' } : { v: null, why: 'sem dado no TradingView' };
    }
    vars[mode] = v;
  }
  const none = { v: null, src: null };
  return {
    t, cls: 'futuro', fut, price, vars, h: null, q: at ? { time: at } : null, series: [], last: null,
    name: `${fut.name}${contract?.code ? ` · ${contract.code}, vence ${contract.expiry.slice(8, 10)}/${contract.expiry.slice(5, 7)}/${contract.expiry.slice(0, 4)}` : ''}`,
    contract: contract || null, si: null, tv: null, dyc: { dy: null, items: [] }, pl: none, pvp: { ...none }, dy: { ...none },
    peers: null, checks: [], checksFail: [], error: error || (price == null ? 'sem cotação no TradingView' : null), noTrade: false, stale: false, mkt: null,
  };
}

// ---------------------------------------------------------------- Criptomoedas (pedido do usuário, 18/11/2026)

/**
 * Cripto direto (não ETF). Fonte: Yahoo, que só tem pares em dólar (BTC-USD…; os em reais dão 404, testado
 * em 18/11/2026). Em reais: cotação em dólar × dólar do Yahoo (BRL=X) do mesmo dia; conferido com o
 * CoinGecko: BTC em reais −0,14%, a mesma diferença do preço em dólar (só o horário da cotação).
 * Chaves: BTC-USD (padrão ao digitar BTC) e BTC-BRL (digitando BTC-BRL, BTCBRL ou BTC/BRL).
 */
export const isCrypto = t => /^[A-Z][A-Z0-9]{1,9}-(USD|BRL)$/.test(String(t || ''));
/**
 * Criptos aceitas só pela sigla (BTC, ETH…). Nomes conferidos no Yahoo em 18/11/2026. Ficam de fora siglas
 * que no Yahoo são outro token: TON-USD é um "TON Token" de US$ 0,002 (não o Toncoin), ARB-USD é "ARbit"
 * (não o Arbitrum), AB-USD é "Arma The Battle Ground"; UNI, SUI, APT, PEPE e POL não existem com esse símbolo.
 * Qualquer outra entra só com o sufixo explícito (XYZ-USD), e a inclusão mostra o nome do Yahoo.
 */
export const CRYPTO_BASES = new Set(['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'ADA', 'DOGE', 'TRX', 'AVAX', 'DOT', 'LINK', 'LTC',
  'BCH', 'XLM', 'ATOM', 'SHIB', 'USDT', 'USDC', 'NEAR', 'HBAR', 'ICP', 'ETC', 'AAVE', 'OP']);
export function normalizeCrypto(input) {
  const s = String(input || '').toUpperCase().replace(/\s+/g, '');
  if (/^[A-Z]{4}\d/.test(s)) return null; // ticker da B3
  const quote = q => q === 'BRL' ? 'BRL' : 'USD'; // USDT conta como dólar
  let m = s.match(/^([A-Z][A-Z0-9]{1,9})[-\/](USDT|USD|BRL)$/); // sufixo explícito: qualquer cripto
  if (m) return `${m[1]}-${quote(m[2])}`;
  m = s.match(/^([A-Z]{2,6}?)(USDT|USD|BRL)?$/); // só a sigla, ou colada ao sufixo: lista fechada
  return m && CRYPTO_BASES.has(m[1]) ? `${m[1]}-${quote(m[2])}` : null;
}
/** Símbolo no Yahoo (a versão em reais usa o par em dólar). */
export const yahooKey = t => isCrypto(t) && t.endsWith('-BRL') ? t.replace(/-BRL$/, '-USD') : t;

/** Dólar (fechamento) na data, ou no último dia útil antes dela (fim de semana usa a sexta). */
export function fxAt(fxBars, date) { const i = lastIdxOnOrBefore(fxBars || [], date); return i >= 0 ? fxBars[i].close : null; }

/**
 * Versão em reais de um cripto: cada fechamento × dólar do mesmo dia; preço atual × dólar atual;
 * primeiro pregão × dólar daquele dia (fx.at, buscado à parte). Sem dólar, devolve h nulo (linha sem dado).
 */
export function toBRL(h, q, fx) {
  if (!h?.bars?.length || !fx?.bars?.length) return { h: null, q: null };
  const bars = [];
  for (const b of h.bars) { const k = fxAt(fx.bars, b.date); if (k) bars.push({ ...b, close: b.close * k, adj: (b.adj ?? b.close) * k }); }
  let inception = null;
  if (h.inception) {
    const k = fx.at?.[h.inception.date] ?? (h.inception.date >= fx.bars[0].date ? fxAt(fx.bars, h.inception.date) : null);
    if (k) inception = { ...h.inception, close: h.inception.close * k, adj: (h.inception.adj ?? h.inception.close) * k };
  }
  // Dia em reais (24 h móveis): (1 + variação do cripto em 24 h) × (dólar agora ÷ dólar de 24 h atrás) − 1
  const c = q?.changePct;
  const chgBRL = Number.isFinite(c) && isPos(fx.live) && isPos(fx.h24) ? ((1 + c / 100) * (fx.live / fx.h24) - 1) * 100 : null;
  return { h: { ...h, bars, inception }, q: q && isPos(fx.live) ? { ...q, price: q.price * fx.live, currency: 'BRL', changePct: chgBRL } : q };
}

// ---------------------------------------------------------------- Juros (pedido do usuário, 23/11/2026)

/**
 * Curva de juros: DI futuro (B3) e NTN-B (Tesouro IPCA+ com juros semestrais). Variações em bps:
 * v = diferença em pontos percentuais (bps = v × 100), marcada com unit 'bp'.
 *  - DI: taxa e variações do TradingView (15 min de atraso). O TV dá as variações de período em % da
 *    própria taxa; aqui viram bps com base = taxa ÷ (1 + %/100). Conferido em 23/11/2026 contra o
 *    prefixado do Tesouro Direto de vencimento próximo: 1M DI1F28 +182 bps × prefixado 2028 +160 bps;
 *    6M +90 × +85; DI1F32 1M +278 × +253 (a sobra é de datas e de instrumento).
 *  - NTN-B: taxa indicativa da ANBIMA (fechamento; publicada no fim do dia). O site público só guarda
 *    ~5 pregões, então o painel acumula o que baixa. Período sem ANBIMA acumulada usa o Tesouro Direto
 *    (taxa de venda da manhã), com base e atual do próprio TD e marca "TD" (escolha do usuário,
 *    23/11/2026). Em 18–19/11/2026 o TD diferiu da ANBIMA em até 6,6 bps no nível e 13 bps no dia.
 */
export const isDI = t => /^DI1[FGHJKMNQUVXZ]\d{2}$/.test(String(t || ''));
export const isNtnb = t => /^NTNB20\d{2}$/.test(String(t || ''));
export const isRate = t => isDI(t) || isNtnb(t);
const DI_MONTH = { F: 'jan', G: 'fev', H: 'mar', J: 'abr', K: 'mai', M: 'jun', N: 'jul', Q: 'ago', U: 'set', V: 'out', X: 'nov', Z: 'dez' };

/** DI1F28, DI1F2028, DIF28 → DI1F28; NTN-B 2030, NTNB30, NTN-B2030 → NTNB2030. Outra coisa → null. */
export function normalizeRate(input) {
  const s = String(input || '').toUpperCase().replace(/\s+/g, '');
  let m = s.match(/^DI1?([FGHJKMNQUVXZ])(\d{2}|20\d{2})$/);
  if (m) return `DI1${m[1]}${m[2].slice(-2)}`;
  m = s.match(/^NTN-?B(?:15\/0[58]\/)?(\d{2}|20\d{2})$/);
  return m ? `NTNB${m[1].length === 2 ? '20' + m[1] : m[1]}` : null;
}
/** Junta "NTN-B 2030" e "NTN-B 15/08/2030" (com espaço) antes de o texto digitado ser separado. */
export const joinRateTokens = s => String(s || '').replace(/\bNTN-?B\s+(?:15\/0[58]\/)?(20\d{2}|\d{2})\b/gi, 'NTNB$1');
export const diTvSymbol = t => `BMFBOVESPA:${t.slice(0, 4)}20${t.slice(4)}`;
export function rateName(t, venc = null) {
  if (isDI(t)) return `DI futuro ${DI_MONTH[t[3]]}/20${t.slice(4)}${venc ? ` · vence ${venc.slice(8, 10)}/${venc.slice(5, 7)}/${venc.slice(0, 4)}` : ''}`;
  return `NTN-B (Tesouro IPCA+ juros semestrais) · vence ${venc ? `${venc.slice(8, 10)}/${venc.slice(5, 7)}/${venc.slice(0, 4)}` : t.slice(4)}`;
}

/** Arquivo diário da ANBIMA (ms AAMMDD.txt, campos com @): só NTN-B → { date, ntnb: { ano: { venc, tx } } } ou null. */
export function parseAnbimaMs(text) {
  const iso = x => `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6, 8)}`;
  const out = { date: null, ntnb: {} };
  for (const line of String(text || '').split(/\r?\n/)) {
    const f = line.split('@');
    if (f[0] !== 'NTN-B' || f.length < 8 || !/^\d{8}$/.test(f[1]) || !/^\d{8}$/.test(f[4])) continue;
    const tx = Number(String(f[7]).replace(',', '.')); // Tx. Indicativas
    if (f[7] === '' || !Number.isFinite(tx)) continue;
    out.date = iso(f[1]);
    out.ntnb[f[4].slice(0, 4)] = { venc: iso(f[4]), tx };
  }
  return out.date ? out : null;
}

/** Junta os arquivos baixados ao acumulado { days: {data: {ano: taxa}}, venc: {ano: data}, miss: [datas sem arquivo] }. */
export function mergeAnbima(anb, results) {
  const out = { days: { ...(anb?.days || {}) }, venc: { ...(anb?.venc || {}) }, miss: [...(anb?.miss || [])] };
  for (const r of results) {
    if (!r?.parsed) continue;
    out.days[r.parsed.date] = Object.fromEntries(Object.entries(r.parsed.ntnb).map(([y, x]) => [y, x.tx]));
    for (const [y, x] of Object.entries(r.parsed.ntnb)) out.venc[y] = x.venc;
  }
  // dia útil sem arquivo (404) anterior ao último publicado: feriado ou já fora da janela pública (~5
  // pregões); não volta a existir, então não tenta de novo. Erro de rede não entra aqui (só 404).
  const last = Object.keys(out.days).sort().at(-1);
  for (const r of results) if (!r?.parsed && last && r.date < last && !out.miss.includes(r.date)) out.miss.push(r.date);
  out.miss = out.miss.filter(d => !last || d >= addDays(last, -40)).sort();
  return out;
}

/** Datas a buscar na ANBIMA: dias úteis (seg–sex) dos últimos 10 dias corridos que ainda não temos. */
export function anbimaWanted(anb, today) {
  const out = [];
  for (let i = 0; i <= 10; i++) {
    const d = addDays(today, -i);
    const wd = new Date(d + 'T12:00:00Z').getUTCDay();
    if (wd === 0 || wd === 6 || anb?.days?.[d] || anb?.miss?.includes(d)) continue;
    out.push(d);
  }
  return out;
}

/**
 * CSV do Tesouro Direto (Tesouro Transparente, "Taxas dos Títulos Ofertados"): NTN-B = "Tesouro IPCA+
 * com Juros Semestrais", taxa de venda da manhã. → { ano: { venc, s: [[data, taxa], …] } }, datas crescentes.
 */
export function parseTesouroCsv(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.startsWith('Tesouro IPCA+ com Juros Semestrais;')) continue;
    const f = line.split(';');
    const v = (f[1] || '').split('/'), d = (f[2] || '').split('/');
    if (v.length !== 3 || d.length !== 3 || !f[4]) continue;
    const tx = Number(f[4].replace(',', '.'));
    if (!Number.isFinite(tx)) continue;
    (out[v[2]] ||= { venc: `${v[2]}-${v[1]}-${v[0]}`, s: [] }).s.push([`${d[2]}-${d[1]}-${d[0]}`, tx]);
  }
  for (const k of Object.keys(out)) out[k].s.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out;
}

const TV_PERF_RATE = { d5: 'Perf.W', d30: 'Perf.1M', m6: 'Perf.6M', ytd: 'Perf.YTD', y1: 'Perf.Y', y5: 'Perf.5Y' };
const NA_RATE = { v: null, why: 'Não se aplica a juros' };
function rateRowBase(t, price, v, extra) {
  const none = { v: null, src: null };
  return {
    t, cls: 'juros', price, vars: { price: v, tr: v }, h: null, q: null, series: [], last: null, si: null, tv: null,
    dyc: { dy: null, items: [] }, pl: none, pvp: { ...none }, dy: { ...none }, peers: null, checks: [], checksFail: [],
    noTrade: false, stale: false, mkt: null, ...extra,
  };
}

/** DI futuro a partir do TradingView: { close, change_abs, Perf.*, expiration, at }. */
export function buildDIRow({ t, di, error = null }) {
  const price = Number.isFinite(di?.close) ? di.close : null;
  const v = {};
  v.dia = price != null && Number.isFinite(di?.change_abs)
    ? { v: di.change_abs, unit: 'bp', base: null, baseValue: price - di.change_abs, tv: 'dia' }
    : { v: null, why: 'sem dado no TradingView' };
  for (const [k, col] of Object.entries(TV_PERF_RATE)) {
    const p = di?.[col];
    if (price != null && Number.isFinite(p) && p > -100) {
      const base = price / (1 + p / 100);
      v[k] = { v: price - base, unit: 'bp', base: null, baseValue: base, tv: 'periodo' };
    } else v[k] = { v: null, why: 'sem dado no TradingView' };
  }
  v.ini = NA_RATE;
  const e = di?.expiration ? String(di.expiration) : null;
  const venc = e && /^\d{8}$/.test(e) ? `${e.slice(0, 4)}-${e.slice(4, 6)}-${e.slice(6, 8)}` : null;
  return rateRowBase(t, price, v, {
    name: rateName(t, venc), venc, q: di?.at ? { time: di.at } : null,
    rate: { src: 'tv', at: di?.at || null }, error: error || (price == null ? 'sem taxa no TradingView' : null),
  });
}

/**
 * NTN-B. anb: ANBIMA acumulada { days, venc }; td: Tesouro Direto { ano: { venc, s } }.
 * Atual = última taxa indicativa da ANBIMA (A0). Datas-base pelo calendário de pregões (datas da ANBIMA e
 * do TD): Dia = pregão anterior; 5d = 5 pregões antes; 30d, 6M, 1A, 5A = último pregão até A0 − período;
 * YTD = último pregão do ano anterior. Base da ANBIMA quando acumulada nesse dia; senão Tesouro Direto
 * (variação do próprio TD: atual do TD no dia A0 contra a base do TD), com marca "TD".
 */
export function buildNtnbRow({ t, anb, td, error = null }) {
  const yr = t.slice(4);
  const days = anb?.days || {};
  const aDates = Object.keys(days).filter(d => Number.isFinite(days[d]?.[yr])).sort();
  const A0 = aDates.at(-1) || null;
  const price = A0 ? days[A0][yr] : null;
  const tdS = (td?.[yr]?.s || []).map(([date, close]) => ({ date, close }));
  const venc = anb?.venc?.[yr] || td?.[yr]?.venc || null;
  const cal = [...new Set([...Object.keys(days), ...tdS.map(x => x.date)])].filter(d => A0 && d <= A0).sort();
  const i0 = cal.length - 1;
  const mk = (baseDate, why) => {
    if (price == null) return { v: null, why: 'sem taxa da ANBIMA' };
    if (!baseDate) return { v: null, why: why || 'histórico insuficiente' };
    const a = days[baseDate]?.[yr];
    if (Number.isFinite(a)) return { v: price - a, unit: 'bp', base: baseDate, baseValue: a, src: 'anbima' };
    const ib = lastIdxOnOrBefore(tdS, baseDate), ic = lastIdxOnOrBefore(tdS, A0);
    if (ib >= 0 && ic > ib && tdS[ib].date >= addDays(baseDate, -7) && tdS[ic].date >= addDays(A0, -5)) {
      return { v: tdS[ic].close - tdS[ib].close, unit: 'bp', base: tdS[ib].date, baseValue: tdS[ib].close, td: { date: tdS[ic].date, value: tdS[ic].close } };
    }
    return { v: null, why: tdS.length ? `sem base: Tesouro Direto tem este título desde ${tdS[0].date.split('-').reverse().join('/')}` : 'sem histórico (a ANBIMA só guarda ~5 pregões e o Tesouro Direto não respondeu)' };
  };
  const at = target => { const i = lastIdxOnOrBefore(cal.map(date => ({ date })), target); return i >= 0 ? cal[i] : null; };
  const since = tdS.length ? `o Tesouro Direto tem este título desde ${tdS[0].date.split('-').reverse().join('/')}` : null;
  const mkAt = target => { const b = at(target); return mk(b, b ? null : since || 'histórico insuficiente'); };
  const v = {};
  v.dia = mk(i0 >= 1 ? cal[i0 - 1] : null);
  v.d5 = mk(i0 >= 5 ? cal[i0 - 5] : null);
  if (A0) {
    v.d30 = mkAt(addDays(A0, -30));
    v.m6 = mkAt(addMonths(A0, -6));
    v.ytd = mkAt(`${Number(A0.slice(0, 4)) - 1}-12-31`);
    v.y1 = mkAt(addYears(A0, -1));
    v.y5 = mkAt(addYears(A0, -5));
  } else for (const k of ['d30', 'm6', 'ytd', 'y1', 'y5']) v[k] = mk(null);
  v.ini = NA_RATE;
  return rateRowBase(t, price, v, {
    name: rateName(t, venc), venc, rate: { src: 'anbima', date: A0 },
    error: error || (price == null ? (venc || tdS.length ? 'sem taxa da ANBIMA' : 'vencimento não encontrado na ANBIMA') : null),
  });
}

// ---------------------------------------------------------------- Agrupamento da lista

/**
 * ETF de renda fixa: índice de títulos públicos, crédito ou juros (IMA-B, IRF-M, Tesouro, Selic, Treasury,
 * debêntures, "Renda Fixa"). O resto é renda variável (ações, exterior, ouro, cripto), que é como a
 * Receita trata ETF que não é de renda fixa. Regras conferidas com as descrições do TradingView de 16/11/2026.
 */
const RE_ETF_RF = /RENDA FIXA|IMA-?B|IRF-?M|IDKA|TESOURO|TREASURY|SELIC|DEB[EÊ]NTURE|TAXAS? DE JUROS|\bCDI\b|IPCA\s?\+/;
export function etfKind(name) { return RE_ETF_RF.test(String(name || '').toUpperCase()) ? 'Renda fixa' : 'Renda variável'; }

/**
 * Administradoras de shopping. A B3 as põe em Financeiro › Exploração de Imóveis, junto com galpões e
 * escritórios (LOGG3, HBRE3, SYNE3); a separação é pedido do usuário (16/11/2026: ALOS3 e MULT3).
 * Iguatemi (IGTI), General Shopping (GSHP3) e BR Malls (BRML3, incorporada pela Allos) são do mesmo ramo.
 */
export const SHOPPINGS = new Set(['ALOS3', 'MULT3', 'IGTI11', 'IGTI3', 'IGTI4', 'GSHP3', 'BRML3']);

/**
 * Holdings que a B3 põe no segmento Bancos, mas não são banco (pedido do usuário: "bancos de fato"):
 * Itaúsa (ITSA) e Alfa Holdings (RPAD). Conferido na lista do Status Invest de 13/11/2026.
 */
export const NOT_BANKS = new Set(['ITSA3', 'ITSA4', 'RPAD3', 'RPAD5', 'RPAD6']);

export const NO_CLASS = 'Sem classificação B3';

/**
 * Nome do grupo de uma linha (PC e celular usam esta mesma função).
 *  - Ações e BDRs: classificação da B3 (Status Invest) no nível escolhido. No nível "setor", com as
 *    subdivisões pedidas pelo usuário (16/11/2026):
 *      Consumo Cíclico → separa Construção civil;
 *      Consumo não Cíclico → separa Frigoríficos (Carnes e Derivados) e Supermercados (Comércio e
 *        Distribuição › Alimentos);
 *      Financeiro → Bancos, Shoppings (administradoras) e Outras financeiras.
 *  - FIIs: segmento. Fiagro, FI-Infra, FIP-IE: o tipo. ETFs: renda fixa ou renda variável.
 */
export function groupName({ t, cls, name, tvName, sec, sub, seg }, level = 'sec') {
  if (cls === 'juros') return isDI(t) ? 'DI futuro' : 'NTN-B (IPCA+)';
  if (cls === 'cripto') return String(t).endsWith('-BRL') ? 'Em reais (convertido pelo dólar)' : 'Em dólar';
  if (cls === 'exterior') return 'EUA (em dólar)';
  if (cls === 'futuro') return FUTURES[t]?.group || (FUTURES[t]?.region === 'Brasil' ? 'Índices B3' : 'Índices EUA');
  if (cls === 'etf') return etfKind(tvName || name);
  if (cls === 'fundo') return fundKind(tvName || name, t);
  if (cls === 'fii') return seg ? `FII · ${seg}` : 'FII · sem segmento';
  if (cls !== 'acao' && cls !== 'bdr') return 'Outros';
  if (!sec) return NO_CLASS;
  if (level === 'sub') return sub || sec;
  if (level === 'seg') return seg || sub || sec;
  if (sec === 'Consumo Cíclico' && sub === 'Construção Civil') return `${sec} · Construção civil`;
  if (sec === 'Consumo não Cíclico') {
    if (seg === 'Carnes e Derivados') return `${sec} · Frigoríficos`;
    if (sub === 'Comércio e Distribuição') return `${sec} · Supermercados e atacarejo`;
  }
  if (/^Financeiro/.test(sec)) {
    if (SHOPPINGS.has(t)) return `${sec} · Shoppings`;
    if (seg === 'Bancos' && !NOT_BANKS.has(t)) return `${sec} · Bancos`;
    return `${sec} · Outras financeiras`;
  }
  return sec;
}

// ---------------------------------------------------------------- Classificação e conferência

// "FIGARO": erro de digitação na descrição do TradingView para RURA11 (Itaú Asset Rural Fiagro), 16/11/2026
const RE_FIAGRO = /FIAGRO|FIGARO|AGROINDUSTRI|CADEIAS PRODUTIVAS/;
const RE_OUTRO_FUNDO = /FIAGRO|FIGARO|AGROINDUSTRI|CADEIAS PRODUTIVAS|INFRA|PARTICIPA[CÇ]/;

/**
 * Ajustes de classificação informados pelo usuário, quando as fontes classificam diferente.
 * BTRA11 (16/11/2026): é Fiagro; a descrição oficial ainda diz "Fundo de Investimento Imobiliário BTG
 * Pactual Terras Agrícolas" e ele não está na lista de FIIs do Status Invest.
 */
export const CLASS_OVERRIDE = {
  BTRA11: { cls: 'fundo', kind: 'Fiagro' },
};
const RE_FII = /\bFII\b|IMOBILI/;
const RE_ETF = /\bETF\b|ÍNDICE|INDICE|ISHARES|IT NOW|TREND/;
const RE_UNIT = /\bUNITS?\b/;

/**
 * Classe do ativo. Ordem: listas do Status Invest (oficial para ação/FII/BDR) → TradingView → nome no Yahoo.
 * Armadilha do TradingView: units (TAEE11, BPAC11) vêm como fund/etf; a descrição delas diz "Unit(s)".
 * Fiagro, FI-Infra e FIP-IE viram 'fundo' (mesma aba dos FIIs, a pedido do usuário).
 */
export function classify(ticker, si, tv, yahooMeta) {
  if (isRate(ticker)) return 'juros';
  if (FUTURES[ticker] || yahooMeta?.type === 'FUTURE') return 'futuro';
  if (isCrypto(ticker) || yahooMeta?.type === 'CRYPTOCURRENCY') return 'cripto';
  if (isForeign(ticker)) return 'exterior';
  if (CLASS_OVERRIDE[ticker]) return CLASS_OVERRIDE[ticker].cls;
  if (si?.acao?.has(ticker)) return 'acao';
  if (si?.fii?.has(ticker)) return 'fii';
  if (si?.bdr?.has(ticker)) return 'bdr';
  if (tv) {
    const d = String(tv.name || '').toUpperCase();
    if (tv.type === 'dr') return 'bdr';
    if (tv.type === 'stock') return 'acao';
    if (tv.type === 'fund' && tv.subtype === 'etf') return RE_UNIT.test(d) ? 'acao' : 'etf';
    if (tv.type === 'fund') return RE_OUTRO_FUNDO.test(d) ? 'fundo' : RE_FII.test(d) ? 'fii' : 'fundo';
  }
  const n = (yahooMeta?.name || '').toUpperCase();
  if (RE_OUTRO_FUNDO.test(n)) return 'fundo';
  if (RE_FII.test(n)) return 'fii';
  if (RE_ETF.test(n)) return 'etf';
  return 'outro';
}

/** Rótulo do fundo listado que não é FII (pela descrição/nome; ajuste do usuário tem prioridade). */
export function fundKind(name, ticker) {
  if (ticker && CLASS_OVERRIDE[ticker]?.kind) return CLASS_OVERRIDE[ticker].kind;
  const n = String(name || '').toUpperCase();
  if (RE_FIAGRO.test(n)) return 'Fiagro';
  if (/PARTICIPA[CÇ]|FIP/.test(n)) return 'FIP-IE';
  if (/INFRA/.test(n)) return 'FI-Infra';
  return 'Fundo';
}

export const TOL = { price: 0.015, mult: 0.15, dy: 1.0, dia: 0.0075 };

/** Conferência entre fontes. Retorna lista de checagens com status. */
export function crossChecks({ price, si, tv, dyCalc, cls, dia = null }) {
  const checks = [];
  const rel = (a, b) => Math.abs(a / b - 1);
  // Dia (fração) contra a variação do dia do TradingView (%): pega série do Yahoo com pregão faltando
  if (typeof dia === 'number' && tv && typeof tv.change === 'number') {
    const t = tv.change / 100;
    checks.push({ metric: 'Dia', base: ['Yahoo', dia], alt: [['TradingView', t]], ok: Math.abs(t - dia) <= TOL.dia, tol: '0,75 p.p.' });
  }
  if (isPos(price)) {
    const alt = [];
    if (si && isPos(si.price)) alt.push(['Status Invest', si.price]);
    if (tv && isPos(tv.close)) alt.push(['TradingView', tv.close]);
    if (alt.length) checks.push({ metric: 'Preço', base: ['Yahoo', price], alt, ok: alt.some(([, v]) => rel(v, price) <= TOL.price), tol: '1,5%' });
  }
  if (cls === 'acao' && si && tv) {
    if (isPos(si.pl) && isPos(tv.pl)) checks.push({ metric: 'P/L', base: ['Status Invest', si.pl], alt: [['TradingView', tv.pl]], ok: rel(tv.pl, si.pl) <= TOL.mult, tol: '15%' });
    if (isPos(si.pvp) && isPos(tv.pvp)) checks.push({ metric: 'P/VP', base: ['Status Invest', si.pvp], alt: [['TradingView', tv.pvp]], ok: rel(tv.pvp, si.pvp) <= TOL.mult, tol: '15%' });
  }
  if (si && typeof si.dy === 'number') {
    const alt = [];
    if (typeof dyCalc === 'number') alt.push(['Proventos Yahoo', dyCalc]);
    if (cls === 'acao' && tv && typeof tv.dy === 'number') alt.push(['TradingView', tv.dy]);
    // Confirmado se ao menos uma fonte independente concorda (mesma regra do preço). Com "todas", o DY
    // errado do TradingView acendia alarme falso (caso real 13/11/2026: BBDC4 SI 11,11%, Yahoo 11,10%, TV 1,46%).
    if (alt.length) checks.push({ metric: 'DY', base: ['Status Invest', si.dy], alt, ok: alt.some(([, v]) => Math.abs(v - si.dy) <= TOL.dy), tol: '1 p.p.' });
  } else if (cls === 'acao' && tv && typeof tv.dy === 'number' && typeof dyCalc === 'number') {
    // sem Status Invest o DY exibido vem do TradingView; confere com os proventos do Yahoo
    checks.push({ metric: 'DY', base: ['TradingView', tv.dy], alt: [['Proventos Yahoo', dyCalc]], ok: Math.abs(dyCalc - tv.dy) <= TOL.dy, tol: '1 p.p.' });
  }
  return checks;
}

/**
 * Pregão aberto/fechado.
 * 1) Se a faixa foi consultada há pouco (ibovMeta.fetchedAt), decide pelas cotações: aberto se, na consulta,
 *    o Ibovespa tinha negócio de hoje com no máximo 25 min de defasagem (o Yahoo atrasa ~15 min).
 *    Motivo: em 13/11/2026 o Yahoo informou fim do pregão às 17h, mas houve negócios até 18h.
 * 2) Sem consulta recente: usa o período regular informado pelo Yahoo (lida com feriados).
 */
export function marketState(nowMs, ibovMeta) {
  const f = ibovMeta?.fetchedAt;
  if (f && nowMs - f < 40 * 60_000 && ibovMeta.time && brDate(ibovMeta.time) === brDate(nowMs)) {
    if (f - ibovMeta.time <= 25 * 60_000) return 'aberto';
    if (nowMs >= (ibovMeta.regularStart ?? 0)) return 'fechado';
  }
  if (ibovMeta?.regularStart && ibovMeta?.regularEnd) {
    const today = brDate(nowMs);
    if (nowMs >= ibovMeta.regularStart && nowMs <= ibovMeta.regularEnd && brDate(ibovMeta.regularStart) === today) {
      // Houve negócio hoje? (em feriado o Yahoo não registra negócio no dia)
      if (ibovMeta.time && brDate(ibovMeta.time) === today) return 'aberto';
      // Primeiros minutos: a cotação chega com ~15 min de atraso
      if (nowMs - ibovMeta.regularStart < 30 * 60_000) return 'abertura';
    }
  }
  return 'fechado';
}

/**
 * Janela em que a página atualiza a cada 30 min: seg–sex, 9h–18h35 de Brasília. Começa às 9h porque os
 * futuros de índice e o DI abrem às 9h (pedido do usuário, 24/11/2026; antes era 9h45).
 * Vai até 18h35 para incluir a rodada das 18h32: com o pregão terminando às 18h e o atraso de ~15 min do
 * Yahoo, a rodada das 18h02 ainda pega preços de ~17h47; a das 18h32 pega o fechamento.
 */
export function inRefreshWindow(nowMs) {
  const { wd, minutes } = brClock(nowMs);
  return wd >= 1 && wd <= 5 && minutes >= 9 * 60 && minutes <= 18 * 60 + 35;
}

/** Próximo horário de atualização: próximo :02 ou :32 dentro da janela; fora dela, próxima abertura da janela. */
export function nextRefreshAt(nowMs) {
  const step = 60_000;
  let t = Math.ceil((nowMs + 1) / step) * step;
  for (let i = 0; i < 60 * 24 * 8; i++, t += step) {
    const { minutes } = brClock(t);
    const mm = minutes % 60;
    if (inRefreshWindow(t) && (mm === 2 || mm === 32)) return t;
  }
  return nowMs + 30 * 60_000;
}

// ---------------------------------------------------------------- Linha calculada (PC e espelho do celular)

const evKey = e => `${e.date}|${e.amount ?? e.ratio}`;
const mergeEv = (a, b) => { const m = new Map((a || []).map(e => [evKey(e), e])); (b || []).forEach(e => m.set(evKey(e), e)); return [...m.values()].sort((x, y) => x.date < y.date ? -1 : 1); };

/**
 * Junta a busca leve (últimos pregões) ao histórico guardado, descarta trechos de dado errado do Yahoo
 * (cleanGlitches) e recalcula os saltos atípicos (findJumps).
 */
export function mergeHistory(h, recent) {
  const out = { ...h, bars: mergeBars(h.bars || [], recent.bars || []), divs: mergeEv(h.divs, recent.divs), splits: mergeEv(h.splits, recent.splits), name: h.name || recent.meta?.name || null };
  const cg = cleanGlitches(out.bars, out.splits);
  return { ...out, bars: cg.bars, glitches: [...new Set([...(h.glitches || []), ...cg.removed.map(b => b.date)])], jumps: findJumps(cg.bars, out.splits) };
}

/**
 * Tudo o que aparece numa linha do painel, a partir dos dados já buscados. Usada pela extensão (app.js)
 * e pelo espelho do celular (mirror/build.mjs), para os dois mostrarem exatamente os mesmos números.
 *  h: histórico {bars, divs, splits, inception, jumps, name}; q: cotação (meta do Yahoo);
 *  si: linha do Status Invest; siUniverse: lista da classe (medianas); siAt/tvAt: horário dos dados;
 *  ibovMeta: meta do Ibovespa com fetchedAt (estado do pregão e pregão atual).
 */
export function buildRow({ t, cls, h, q, si = null, siUniverse = null, siAt = null, tv = null, tvAt = null, ibovMeta = null, now = Date.now(), error = null }) {
  // Sem negócio no último pregão: o preço repete o último negócio e a série ganha uma barra no pregão atual,
  // para o Dia sair 0% e os demais períodos contarem a partir de hoje (não da data do último negócio).
  const ibovDate = ibovMeta?.time ? brDate(ibovMeta.time) : null;
  let series = h ? buildSeries(h.bars, q) : [];
  const lastTrade = series[series.length - 1];
  const noTrade = cls !== 'cripto' && cls !== 'exterior' &&!!(lastTrade && ibovDate && lastTrade.date < ibovDate); // cripto negocia todo dia
  if (noTrade) series = [...series, { date: ibovDate, close: lastTrade.close, adj: lastTrade.adj, carried: true }];
  // Yahoo com fechamentos nulos no meio da série: refaz o fechamento do pregão anterior (ver fillPrevGap)
  const eventDates = [...(h?.divs || []), ...(h?.splits || [])].map(e => e.date);
  const fix = cls !== 'cripto' ? fillPrevGap(series, q, eventDates) : null;
  let seriesVar = fix ? fix.seriesVar : series;
  if (fix) series = fix.series;
  // Data ex que o Yahoo ainda não registrou: ajusta o `adj` das barras anteriores (só o Retorno total; ver inferPendingEx)
  const ex = (!fix && cls !== 'cripto') ? inferPendingEx(series, q, eventDates) : null;
  if (ex) { series = series.map((b, i) => (i < series.length - 1 && b.adj != null ? { ...b, adj: r6(b.adj * ex.k) } : b)); seriesVar = series; }
  const last = series[series.length - 1];
  const price = (q?.price > 0 && q.time && (!lastTrade || quoteDate(q) >= lastTrade.date)) ? q.price : (last?.close ?? null);
  const vars = { price: computeVariations(seriesVar, 'price', h?.inception), tr: computeVariations(seriesVar, 'tr', h?.inception) };
  if (fix) for (const m of ['price', 'tr']) if (vars[m].dia?.v != null) vars[m].dia = { ...vars[m].dia, derived: true };
  if (ex) for (const m of ['price', 'tr']) if (vars[m].dia?.v != null) vars[m].dia = { ...vars[m].dia, ex: { amount: ex.amount, yahooPct: ex.yahooPct, ccPct: ex.ccPct } };
  if (cls === 'cripto' && q) {
    // Dia do cripto: 24 h móveis (agora × 24 h atrás), como CoinGecko e corretoras; escolha do usuário em 18/11/2026.
    // O Yahoo já entrega isso em regularMarketChangePercent (conferido com barras de 1 h: −1,546% × −1,537%).
    const c = q.changePct;
    for (const m of ['price', 'tr']) vars[m].dia = Number.isFinite(c) ? { v: c / 100, base: null, roll24: true } : { v: null, base: null, why: 'variação de 24 h indisponível' };
  }
  const dyc = dyFromDivs(h?.divs, last?.date, price);
  const dyYahoo = dyc.items.length ? dyc.dy : null; // sem proventos registrados no Yahoo = sem dado (não 0%)

  const pick = (...opts) => { for (const [v, src] of opts) if (typeof v === 'number' && Number.isFinite(v)) return { v, src }; return { v: null, src: null }; };
  let pl = { v: null, src: null }, pvp = { v: null, src: null }, dy = { v: null, src: null };
  if (cls === 'acao') { pl = pick([si?.pl, 'Status Invest'], [tv?.pl, 'TradingView']); pvp = pick([si?.pvp, 'Status Invest'], [tv?.pvp, 'TradingView']); dy = pick([si?.dy, 'Status Invest'], [tv?.dy, 'TradingView'], [dyYahoo, 'Proventos Yahoo']); }
  else if (cls === 'fii') { pvp = pick([si?.pvp, 'Status Invest']); dy = pick([si?.dy, 'Status Invest'], [dyYahoo, 'Proventos Yahoo']); }
  else if (cls === 'bdr') { pl = pick([si?.pl, 'Status Invest']); pvp = pick([si?.pvp, 'Status Invest']); dy = pick([si?.dy, 'Status Invest'], [dyYahoo, 'Proventos Yahoo']); }
  else if (dyYahoo != null) { dy = { v: dyYahoo, src: 'Proventos Yahoo' }; }

  // Idade dos dados de múltiplos: antigos se não são do pregão atual, ou têm mais de 1 h com o pregão aberto
  const mkt = marketState(now, ibovMeta);
  const ageOf = at => {
    if (!at) return null;
    const old = (ibovDate && brDate(at) < ibovDate) || (mkt === 'aberto' && now - at > 60 * 60_000);
    return old ? at : null;
  };
  const staleAt = { 'Status Invest': ageOf(siAt), 'TradingView': ageOf(tvAt) };
  for (const m of [pl, pvp, dy]) if (m.src && staleAt[m.src]) m.staleAt = staleAt[m.src];

  const peers = siUniverse && PEER_CFG[cls] ? peerGroup(siUniverse, t, PEER_CFG[cls]) : null;
  // Dia só é conferido com TradingView do mesmo pregão (ageOf: dado antigo não serve de régua) e com negócio hoje
  const checks = crossChecks({ price, si, tv, dyCalc: dyYahoo, cls, dia: (noTrade || staleAt['TradingView']) ? null : vars.price.dia?.v });
  const quoteAge = q?.time ? now - q.time : null;
  const stale = mkt === 'aberto' && quoteAge != null && quoteAge > 50 * 60_000;

  return {
    t, cls, h, q, series, price, last: lastTrade, vars, si, tv, dyc, pl, pvp, dy, peers, checks, gap: fix?.gap || null, ex,
    name: h?.name || q?.name || si?.name || tv?.name || '',
    error, noTrade, stale, mkt,
    checksFail: checks.filter(c => !c.ok),
  };
}

/**
 * ---- Ao vivo no celular (26/11/2026) ----
 * Tudo que tem preço no celular sai de UMA consulta ao TradingView (o Yahoo não libera CORS), sem depender da
 * rodada do GitHub. Futuros da B3 e DI seguem por tvFutures/tvRates; NTN-B é taxa diária da ANBIMA.
 */
export const STRIP_TV = { IBOV: 'BMFBOVESPA:IBOV', IFIX: 'BMFBOVESPA:IFIX', USD: 'FX_IDC:USDBRL', SPX: 'SP:SPX' };
export const FUT_TV = { 'ES=F': 'CME_MINI:ES1!', 'NQ=F': 'CME_MINI:NQ1!', 'YM=F': 'CBOT_MINI:YM1!', 'RTY=F': 'CME_MINI:RTY1!', 'GC=F': 'COMEX:GC1!' };
const LIVE_B3 = new Set(['acao', 'fii', 'fundo', 'bdr', 'etf', 'outro']);

/** Papel negociado nos EUA (EWZ, SPY, AAPL): só letras. Ticker da B3 sempre termina em número. */
export function isForeign(t) {
  const s = String(t || '');
  return /^[A-Z]{1,5}$/.test(s) && !FUTURES[s] && !normalizeFuture(s);
}
const foreignSymbols = t => ['AMEX', 'NASDAQ', 'NYSE'].map(x => `${x}:${t}`);

function liveCandidates(row) {
  if (row.cls === 'exterior') return foreignSymbols(row.t);
  if (row.cls === 'cripto') return [`CRYPTO:${row.t.split('-')[0]}USD`];
  if (row.cls === 'futuro') return FUT_TV[row.t] ? [FUT_TV[row.t]] : [];
  return LIVE_B3.has(row.cls) ? [`BMFBOVESPA:${row.t}`] : [];
}

/** Símbolos do TradingView para a faixa do topo e as linhas. */
export function liveSymbols(rows) {
  return [...new Set([...Object.values(STRIP_TV), ...rows.flatMap(liveCandidates)])];
}

/**
 * Aplica as cotações { símbolo: {close, change, chg24} } na faixa e nas linhas (altera `data`).
 * Dia = variação do próprio TradingView (e não a base do servidor, que pode ser de outro dia); os demais períodos
 * seguem a base do servidor (repriceVars). Cripto: Dia = 24 h móveis. Devolve as linhas atualizadas.
 */
export function applyLive(data, quotes, now = Date.now()) {
  const ok = x => x && x.close > 0;
  for (const [k, sym] of Object.entries(STRIP_TV)) {
    const q = quotes[sym];
    if (ok(q)) data.strip[k] = { ...(data.strip[k] || {}), price: q.close, changePct: q.change, time: now };
  }
  const usd = quotes[STRIP_TV.USD];
  const done = new Set();
  for (const row of data.rows) {
    const q = liveCandidates(row).map(s => quotes[s]).find(ok);
    if (!q) continue;
    const brl = row.cls === 'cripto' && row.t.endsWith('-BRL');
    if (brl && !ok(usd)) continue;
    const price = brl ? q.close * usd.close : q.close;
    if (row.price > 0 && (price / row.price < 0.5 || price / row.price > 2)) continue; // salto absurdo: mantém o servidor
    let chg = row.cls === 'cripto' ? q.chg24 : q.change;
    if (brl && Number.isFinite(chg)) chg = Number.isFinite(usd.change) ? ((1 + chg / 100) * (1 + usd.change / 100) - 1) * 100 : null;
    const vars = {};
    for (const m of ['price', 'tr']) {
      vars[m] = row.price > 0 ? repriceVars(row.vars[m], row.price, price) : { ...row.vars[m] };
      const ex = row.vars[m].dia?.ex || null; // data ex ainda não registrada no Yahoo (inferPendingEx)
      // o Dia do TradingView é fechamento contra fechamento: no Retorno total de uma data ex ele ignoraria o provento
      if (Number.isFinite(chg) && !(ex && m === 'tr')) vars[m].dia = { v: chg / 100, base: null, roll24: row.cls === 'cripto' || null, ...(ex ? { ex } : {}) };
    }
    Object.assign(row, { price, vars, liveAt: now, stale: false, noTrade: false, error: null });
    done.add(row.t);
  }
  return done;
}

/**
 * Leva as variações de um mapa {dia, d5, ...} do preço antigo ao preço novo, mantendo a mesma base de cada período:
 * v' = (1 + v) × novo ÷ antigo − 1 (igual a novo ÷ base − 1 no preço; no retorno total vale enquanto não sai provento novo).
 * Usado pelo celular para atualizar o preço sem baixar o histórico. Não mexe em variações nulas, em bps ou em 24 h.
 */
export function repriceVars(vars, oldPrice, newPrice) {
  if (!vars || !(oldPrice > 0) || !(newPrice > 0)) return vars;
  const out = {};
  for (const [k, x] of Object.entries(vars)) {
    out[k] = (x && Number.isFinite(x.v) && x.unit !== 'bp' && !x.roll24 && !x.tv) ? { ...x, v: (1 + x.v) * newPrice / oldPrice - 1 } : x;
  }
  return out;
}
