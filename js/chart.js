// Gráfico de linha em SVG puro, com cruz de leitura (crosshair) e dica.
import * as F from './fmt.js';

function niceTicks(min, max, count = 4) {
  if (min === max) { min -= 1; max += 1; }
  const span = max - min;
  const step0 = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const norm = step0 / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toFixed(10));
  return { lo, hi, ticks, step };
}

/**
 * Cruz de leitura: mouse (PC) e toque (celular). No toque, arrastar na horizontal move a cruz e rolar na vertical
 * continua rolando a página (decide pelo 1º movimento).
 */
function bindHover(hit, show, hide) {
  hit.addEventListener('mousemove', show);
  hit.addEventListener('mouseleave', hide);
  let x0 = null, y0 = null, mode = null;
  const pt = e => ({ clientX: e.touches[0].clientX });
  hit.addEventListener('touchstart', e => { if (!e.touches.length) return; x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; mode = null; show(pt(e)); }, { passive: true });
  hit.addEventListener('touchmove', e => {
    if (!e.touches.length || x0 == null) return;
    if (!mode) mode = Math.abs(e.touches[0].clientX - x0) >= Math.abs(e.touches[0].clientY - y0) ? 'x' : 'y';
    if (mode === 'x') { if (e.cancelable) e.preventDefault(); show(pt(e)); } else hide();
  }, { passive: false });
  const end = () => { x0 = y0 = mode = null; };
  hit.addEventListener('touchend', end);
  hit.addEventListener('touchcancel', () => { end(); hide(); });
}

/**
 * points: [{date:'AAAA-MM-DD', value}] (diário) ou [{t: ms, value}] (intradiário)
 * opts: { height, valueFmt, label, empty (texto sem dados), xLabel(p), tipLabel(p), ref (linha de base; padrão:
 *         1º valor), refTxt (ex.: "vs fechamento anterior") }
 */
export function lineChart(el, points, opts = {}) {
  el.innerHTML = '';
  if (!points || points.length < 2) { el.innerHTML = `<div class="chart-empty">${F.esc(opts.empty || 'Sem histórico suficiente para este período.')}</div>`; return; }
  const W = Math.max(320, el.clientWidth || 640), H = opts.height || 240;
  const m = { l: 56, r: 14, t: 12, b: 26 };
  const xLabel = opts.xLabel || (p => F.dateShort(p.date));
  const tipLabel = opts.tipLabel || (p => F.date(p.date));
  const vals = points.map(p => p.value);
  if (Number.isFinite(opts.ref)) vals.push(opts.ref);
  const { lo, hi, ticks } = niceTicks(Math.min(...vals), Math.max(...vals));
  const x = i => m.l + (i / (points.length - 1)) * (W - m.l - m.r);
  const y = v => m.t + (1 - (v - lo) / (hi - lo)) * (H - m.t - m.b);
  const fmtV = opts.valueFmt || (v => F.num(v, 2));
  const first = Number.isFinite(opts.ref) ? opts.ref : points[0].value, last = points[points.length - 1].value;
  const up = last >= first;

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', H);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${opts.label || 'Gráfico'}: de ${fmtV(points[0].value)} em ${tipLabel(points[0])} a ${fmtV(last)} em ${tipLabel(points[points.length - 1])}`);

  let g = '';
  for (const t of ticks) {
    g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}" class="grid"/>`;
    g += `<text x="${m.l - 8}" y="${y(t) + 4}" class="axis" text-anchor="end">${fmtV(t)}</text>`;
  }
  const nx = Math.min(5, points.length);
  for (let k = 0; k < nx; k++) {
    const i = Math.round(k * (points.length - 1) / (nx - 1));
    const anchor = k === 0 ? 'start' : k === nx - 1 ? 'end' : 'middle';
    g += `<text x="${x(i)}" y="${H - 6}" class="axis" text-anchor="${anchor}">${xLabel(points[i])}</text>`;
  }
  // linha de referência no valor inicial do período
  g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(first)}" y2="${y(first)}" class="ref"/>`;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join('');
  const area = `${d}L${x(points.length - 1).toFixed(1)},${(H - m.b)}L${m.l},${H - m.b}Z`;
  g += `<defs><linearGradient id="cg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="area-top"/><stop offset="1" class="area-bot"/></linearGradient></defs>`;
  g += `<path d="${area}" fill="url(#cg)" class="area"/>`;
  g += `<path d="${d}" class="line ${up ? 'up' : 'down'}"/>`;
  g += `<line class="xh" y1="${m.t}" y2="${H - m.b}" x1="-10" x2="-10"/>`;
  g += `<circle class="dot" r="4.5" cx="-10" cy="-10"/>`;
  g += `<rect class="hit" x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent"/>`;
  svg.innerHTML = g;
  el.appendChild(svg);

  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  tip.hidden = true;
  el.appendChild(tip);
  const xh = svg.querySelector('.xh'), dot = svg.querySelector('.dot'), hit = svg.querySelector('.hit');

  const show = evt => {
    const rect = svg.getBoundingClientRect();
    const px = (evt.clientX - rect.left) * (W / rect.width);
    const i = Math.max(0, Math.min(points.length - 1, Math.round((px - m.l) / (W - m.l - m.r) * (points.length - 1))));
    const p = points[i];
    xh.setAttribute('x1', x(i)); xh.setAttribute('x2', x(i));
    dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(p.value));
    const chg = p.value / first - 1;
    tip.innerHTML = `<b>${tipLabel(p)}</b><span>${fmtV(p.value)}</span><span class="${chg >= 0 ? 'up' : 'down'}">${F.pct(chg)} ${F.esc(opts.refTxt || 'no período')}</span>`;
    tip.hidden = false;
    el.classList.add('hover');
    const left = (x(i) / W) * rect.width;
    tip.style.left = Math.min(rect.width - tip.offsetWidth - 4, Math.max(4, left + 12)) + 'px';
    tip.style.top = Math.max(4, (y(p.value) / H) * rect.height - tip.offsetHeight - 10) + 'px';
  };
  const hide = () => { tip.hidden = true; el.classList.remove('hover'); };
  bindHover(hit, show, hide);
}

/**
 * Gráfico de retorno acumulado (% desde o início do período) do ativo contra índices, com legenda e cruz de leitura.
 * lines: [{ key, label, points: [{date, value (fração) | null, price?}] }]; o 1º é o ativo e todos têm as mesmas datas.
 * `price` (só no ativo): fechamento em R$ mostrado na dica.
 * opts: { height, label (acessibilidade), empty }
 */
export function compareChart(el, lines, opts = {}) {
  el.innerHTML = '';
  const base = lines?.[0]?.points || [];
  if (base.length < 2) { el.innerHTML = `<div class="chart-empty">${F.esc(opts.empty || 'Sem histórico suficiente para este período.')}</div>`; return; }
  const W = Math.max(320, el.clientWidth || 640), H = opts.height || 260;
  const m = { l: 56, r: 14, t: 12, b: 26 };
  const n = base.length;
  const vals = lines.flatMap(l => l.points.map(p => p.value)).filter(Number.isFinite).map(v => v * 100);
  vals.push(0);
  const { lo, hi, ticks, step } = niceTicks(Math.min(...vals), Math.max(...vals));
  const x = i => m.l + (i / (n - 1)) * (W - m.l - m.r);
  const y = v => m.t + (1 - (v - lo) / (hi - lo)) * (H - m.t - m.b); // v em %
  const dec = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  const tickTxt = v => (Math.abs(v) < 1e-9 ? '0' : (v > 0 ? '+' : '') + F.num(v, dec)) + '%';
  const lastOf = l => { for (let i = l.points.length - 1; i >= 0; i--) if (Number.isFinite(l.points[i].value)) return l.points[i].value; return null; };

  // legenda: cor + nome + retorno no período
  const leg = document.createElement('div');
  leg.className = 'cmp-leg';
  leg.innerHTML = lines.map(l => { const v = lastOf(l); return `<span class="lg cl-${F.esc(l.key)}" title="${F.esc(l.tip || '')}"><i></i>${F.esc(l.label)} <b class="${v >= 0 ? 'up' : 'down'}">${F.pct(v)}</b></span>`; }).join('');
  el.appendChild(leg);

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', H);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${opts.label || 'Comparação'}: ${lines.map(l => `${l.label} ${F.pct(lastOf(l))}`).join('; ')}`);

  let g = '';
  for (const t of ticks) {
    g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}" class="grid"/>`;
    g += `<text x="${m.l - 8}" y="${y(t) + 4}" class="axis" text-anchor="end">${tickTxt(t)}</text>`;
  }
  const nx = Math.min(5, n);
  for (let k = 0; k < nx; k++) {
    const i = Math.round(k * (n - 1) / (nx - 1));
    g += `<text x="${x(i)}" y="${H - 6}" class="axis" text-anchor="${k === 0 ? 'start' : k === nx - 1 ? 'end' : 'middle'}">${F.dateShort(base[i].date)}</text>`;
  }
  g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}" class="ref"/>`;
  const path = pts => { let d = '', pen = false; pts.forEach((p, i) => { if (!Number.isFinite(p.value)) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value * 100).toFixed(1)}`; pen = true; }); return d; };
  // índices primeiro, ativo por cima
  for (const l of [...lines.slice(1), lines[0]]) g += `<path d="${path(l.points)}" class="cl-line cl-${F.esc(l.key)}"/>`;
  g += `<line class="xh" y1="${m.t}" y2="${H - m.b}" x1="-10" x2="-10"/>`;
  g += lines.map(l => `<circle class="cl-dot cl-${F.esc(l.key)}" r="4" cx="-10" cy="-10"/>`).join('');
  g += `<rect class="hit" x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent"/>`;
  svg.innerHTML = g;
  el.appendChild(svg);

  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  tip.hidden = true;
  el.appendChild(tip);
  const xh = svg.querySelector('.xh'), dots = [...svg.querySelectorAll('.cl-dot')], hit = svg.querySelector('.hit');

  const show = evt => {
    const rect = svg.getBoundingClientRect();
    const px = (evt.clientX - rect.left) * (W / rect.width);
    const i = Math.max(0, Math.min(n - 1, Math.round((px - m.l) / (W - m.l - m.r) * (n - 1))));
    xh.setAttribute('x1', x(i)); xh.setAttribute('x2', x(i));
    const asset = lines[0].points[i].value;
    lines.forEach((l, k) => {
      const v = l.points[i].value;
      if (Number.isFinite(v)) { dots[k].setAttribute('cx', x(i)); dots[k].setAttribute('cy', y(v * 100)); } else { dots[k].setAttribute('cx', -10); dots[k].setAttribute('cy', -10); }
    });
    const rows = lines.map((l, k) => {
      const v = l.points[i].value;
      const px = l.points[i].price;
      const diff = k > 0 && Number.isFinite(v) && Number.isFinite(asset) ? `<em>ativo ${F.pp((asset - v) * 100)}</em>`
        : k === 0 && px > 0 ? `<em class="px">${F.money(px)}</em>` : '';
      return `<span class="tr cl-${F.esc(l.key)}"><i></i>${F.esc(l.label)} <b class="${v >= 0 ? 'up' : 'down'}">${F.pct(v)}</b>${diff}</span>`;
    }).join('');
    tip.innerHTML = `<b>${F.date(base[i].date)}</b>${rows}`;
    tip.hidden = false;
    el.classList.add('hover');
    const left = (x(i) / W) * rect.width;
    tip.style.left = Math.min(rect.width - tip.offsetWidth - 4, Math.max(4, left + 12)) + 'px';
    tip.style.top = (leg.offsetHeight + 10) + 'px';
  };
  const hide = () => { tip.hidden = true; el.classList.remove('hover'); };
  bindHover(hit, show, hide);
}