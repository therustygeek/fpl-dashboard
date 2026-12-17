'use strict';
// ---------- config (transparent model weights; edit freely) ----------
const W = { ep: 0.5, form: 0.3, fix: 0.4 };   // transfer/captain "model score" weights
const MAXFT = 5, HIT = 4, HALF_SPLIT = 19;     // assumed rule constants (estimates are labelled in the UI)

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = t => '£' + (t / 10).toFixed(1) + 'm';
const num = (v, d = 1) => (v == null || v === '' || isNaN(v)) ? '—' : (+v).toFixed(d);
const fmtInt = v => v == null ? '—' : Number(v).toLocaleString('en-IE');

const S = { boot: null, fixtures: null, entry: null, history: null, transfers: [], picks: null, live: null,
  picksEvent: null, offline: {}, useOffline: false, fetched: {}, warn: [], tab: 'overview', manual: null };
let D = null, timer = null;

const TABS = [['overview', 'Overview'], ['squad', 'Squad'], ['captain', 'Captain'], ['transfers', 'Transfers'],
  ['fixtures', 'Fixtures'], ['scorers', 'Top scorers'], ['prices', 'Prices'], ['history', 'History'], ['data', 'Data & fallback']];

// ---------- data access ----------
function parseId(v) {
  v = String(v || '').trim();
  const m = v.match(/entry\/(\d+)/) || v.match(/^(\d{1,10})$/);
  return m ? m[1] : null;
}
async function api(name, path) {
  if (S.useOffline) {
    if (S.offline[name] != null) return { data: S.offline[name], fetchedAt: null, offline: true };
    throw new Error('no offline data loaded');
  }
  const r = await fetch('/api' + path);
  let j = {};
  try { j = await r.json(); } catch { /* non-JSON error body */ }
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}
async function refresh() {
  const id = parseId($('#mid').value);
  if (!id && !S.useOffline) { setStatus('Enter a valid manager ID or team URL', 'off'); return; }
  if (id) localStorage.setItem('fpl_id', id);
  S.warn = [];
  setStatus('Loading…', 'stale');
  const job = async (name, path, key) => {
    try {
      const r = await api(name, path);
      S[key] = r.data;
      S.fetched[name] = { t: r.fetchedAt, stale: !!r.stale, err: r.error, offline: !!r.offline };
      if (r.stale) S.warn.push(`${name}: showing cached data (${r.error})`);
    } catch (e) { S.warn.push(`${name}: ${e.message}`); }
  };
  await Promise.all([
    job('bootstrap', '/bootstrap', 'boot'), job('fixtures', '/fixtures', 'fixtures'),
    job('entry', `/entry/${id}`, 'entry'), job('history', `/entry/${id}/history`, 'history'),
    job('transfers', `/entry/${id}/transfers`, 'transfers'),
  ]);
  if (!Array.isArray(S.transfers)) S.transfers = [];
  const cur = (S.boot?.events || []).find(e => e.is_current);
  const last = cur ? cur.id : (S.history?.current?.slice(-1)[0]?.event ?? null);
  if (last != null) {
    await job('picks', `/entry/${id}/picks/${last}`, 'picks');
    S.picksEvent = S.picks?.entry_history?.event ?? last;
    if (cur && !cur.finished) await job('live', `/live/${last}`, 'live'); else S.live = null;
  } else if (S.useOffline && S.offline.picks) { S.picks = S.offline.picks; S.picksEvent = S.picks.entry_history?.event ?? null; }
  S.fetched._at = Date.now();
  derive();
  render();
}

// ---------- derivations ----------
function derive() {
  const B = S.boot;
  if (!B || (!S.picks && !S.manual)) { D = null; return; }
  const P = new Map(B.elements.map(e => [e.id, e])), T = new Map(B.teams.map(t => [t.id, t]));
  const cur = B.events.find(e => e.is_current) || null, next = B.events.find(e => e.is_next) || null;
  const nextId = next ? next.id : (cur ? Math.min(cur.id + 1, 38) : 1);
  const fxByTeam = new Map();
  for (const f of S.fixtures || []) {
    if (!f.event) continue;
    for (const [t, o, h, d] of [[f.team_h, f.team_a, true, f.team_h_difficulty], [f.team_a, f.team_h, false, f.team_a_difficulty]]) {
      if (!fxByTeam.has(t)) fxByTeam.set(t, []);
      fxByTeam.get(t).push({ event: f.event, opp: o, home: h, diff: d });
    }
  }
  const src = S.manual || S.picks;
  const eh = src.entry_history || {};
  let squad = src.picks.map(p => ({ pos: p.position, id: p.element, mult: p.multiplier, c: p.is_captain, vc: p.is_vice_captain }));
  let bank = eh.bank ?? S.entry?.last_deadline_bank ?? 0, value = eh.value ?? S.entry?.last_deadline_value ?? 0;
  const notes = [];
  const pe = S.manual ? 99 : S.picksEvent;
  const pending = (S.transfers || []).filter(t => t.event > pe).sort((a, b) => new Date(a.time) - new Date(b.time));
  for (const t of pending) {
    const s = squad.find(x => x.id === t.element_out);
    if (s) {
      if (s.c) notes.push('Your captain was transferred out; set a new one before the deadline.');
      if (s.vc) notes.push('Your vice-captain was transferred out; set a new one before the deadline.');
      s.id = t.element_in; s.c = false; s.vc = false;
    }
    bank += t.element_out_cost - t.element_in_cost; value += t.element_in_cost - t.element_out_cost;
  }
  squad = squad.filter(s => P.has(s.id)).map(s => ({ ...s, el: P.get(s.id) })).sort((a, b) => a.pos - b.pos);
  for (const s of squad) s.sell = sellPrice(s.el);
  const types = Object.fromEntries(B.element_types.map(t => [t.id, t.singular_name_short]));
  const hist = S.history?.current || [];
  const ftInfo = estimateFT(hist, S.history?.chips || []);
  const pendingN = pending.length;
  const ftLeft = Math.max(ftInfo - pendingN, 0), hits = Math.max(pendingN - ftInfo, 0) * HIT;
  const half = g => g <= HALF_SPLIT ? 1 : 2;
  const used = S.history?.chips || [];
  const chipNames = { wildcard: 'Wildcard', freehit: 'Free Hit', bboost: 'Bench Boost', '3xc': 'Triple Captain' };
  const chipsAvail = Object.keys(chipNames).filter(n => !used.some(c => c.name === n && half(c.event) === half(nextId))).map(n => chipNames[n]);
  const liveOK = S.live && cur && !cur.finished && S.picksEvent === cur.id && !pendingN && !S.manual;
  let livePts = null;
  if (liveOK) {
    const m = new Map(S.live.elements.map(e => [e.id, e.stats.total_points]));
    livePts = squad.filter(s => s.pos <= 11).reduce((a, s) => a + (m.get(s.id) || 0) * s.mult, 0);
    for (const s of squad) s.livePts = m.get(s.id) ?? 0;
  }
  D = { P, T, cur, next, nextId, fxByTeam, squad, bank, value, notes, types, ftInfo, ftLeft, hits, pendingN, chipsAvail, livePts, hist };
}
function sellPrice(el) {
  const tr = (S.transfers || []).filter(t => t.element_in === el.id).sort((a, b) => new Date(b.time) - new Date(a.time))[0];
  if (!tr) { const buy = el.now_cost - (el.cost_change_start || 0); return { v: sellFrom(buy, el.now_cost), est: true }; }
  return { v: sellFrom(tr.element_in_cost, el.now_cost), est: false };
}
const sellFrom = (buy, now) => now > buy ? buy + Math.floor((now - buy) / 2) : now;
function estimateFT(hist, chips) {
  let ft = 1;
  const chipEv = new Map(chips.map(c => [c.event, c.name]));
  for (const g of [...hist].sort((a, b) => a.event - b.event)) {
    if (g.event === 1) { ft = 1; continue; }
    const ch = chipEv.get(g.event);
    const usedN = (ch === 'wildcard' || ch === 'freehit') ? 0 : g.event_transfers;
    ft = Math.min(Math.max(ft - usedN, 0) + 1, MAXFT);
  }
  return ft;
}
function fxFor(team, ev) { return (D.fxByTeam.get(team) || []).filter(f => f.event === ev); }
function fxText(team, ev) {
  const l = fxFor(team, ev);
  return l.length ? l.map(f => `${D.T.get(f.opp).short_name}(${f.home ? 'H' : 'A'})`).join('+') : 'BLANK';
}
function fdrChips(team, from, n) {
  let h = '';
  for (let e = from; e < from + n && e <= 38; e++) {
    const l = fxFor(team, e);
    if (!l.length) h += '<span class="fdr fdr0">–</span>';
    else for (const f of l) h += `<span class="fdr fdr${f.diff}" title="GW${e}">${D.T.get(f.opp).short_name}${f.home ? '' : ' a'}</span>`;
  }
  return h;
}
function avgFdr(team, n) {
  const ds = [];
  for (let e = D.nextId; e < D.nextId + n && e <= 38; e++) fxFor(team, e).forEach(f => ds.push(f.diff));
  return ds.length ? ds.reduce((a, b) => a + b, 0) / ds.length : null;
}
const available = p => p.status === 'a' && (p.chance_of_playing_next_round == null || p.chance_of_playing_next_round >= 75);
function score(p) {
  const f = avgFdr(p.team, 3);
  return W.ep * (+p.ep_next || 0) + W.form * (+p.form || 0) + W.fix * (3.5 - (f ?? 3.5));
}
function risk(p) {
  const c = p.chance_of_playing_next_round;
  if (p.status === 'i' || p.status === 'u' || p.status === 's' || c === 0) return 'out';
  if (p.status !== 'a' || (c != null && c < 100)) return 'doubt';
  return '';
}

// ---------- suggestions ----------
function transferSuggestions() {
  const squadIds = new Set(D.squad.map(s => s.id));
  const clubCount = new Map();
  D.squad.forEach(s => clubCount.set(s.el.team, (clubCount.get(s.el.team) || 0) + 1));
  const pool = S.boot.elements.filter(p => available(p) && p.minutes >= 90 && !squadIds.has(p.id));
  const out = [];
  for (const s of D.squad) {
    const budget = D.bank + s.sell.v;
    const cands = pool.filter(c => c.element_type === s.el.element_type && c.now_cost <= budget &&
      ((clubCount.get(c.team) || 0) - (c.team === s.el.team ? 1 : 0)) < 3);
    const base = score(s.el);
    const best = cands.map(c => ({ c, gain: score(c) - base })).filter(x => x.gain > 0.3).sort((a, b) => b.gain - a.gain).slice(0, 3);
    out.push({ s, base, best });
  }
  return out;
}
function insights() {
  const L = [];
  const starters = D.squad.filter(s => s.pos <= 11);
  const capC = captainRank()[0];
  if (capC) L.push(['', `Top captain option by FPL's expected points: <b>${esc(capC.el.web_name)}</b> (ep_next ${num(capC.el.ep_next)}, ${esc(fxText(capC.el.team, D.nextId))}).`]);
  const cap = D.squad.find(s => s.c);
  if (cap && capC && cap.id !== capC.id) L.push(['w', `Current captain <b>${esc(cap.el.web_name)}</b> has ep_next ${num(cap.el.ep_next)} vs ${num(capC.el.ep_next)} for ${esc(capC.el.web_name)}. Captain is from your last saved GW picks.`]);
  starters.filter(s => risk(s.el)).forEach(s => L.push([risk(s.el) === 'out' ? 'b' : 'w', `<b>${esc(s.el.web_name)}</b>: ${esc(s.el.news || 'availability flagged')}${s.el.chance_of_playing_next_round != null ? ` (${s.el.chance_of_playing_next_round}% chance next GW)` : ''}.`]));
  const sug = transferSuggestions().filter(x => x.best.length).sort((a, b) => b.best[0].gain - a.best[0].gain)[0];
  if (sug) L.push(['', `Best model-ranked swap: <b>${esc(sug.s.el.web_name)}</b> → <b>${esc(sug.best[0].c.web_name)}</b> (score +${num(sug.best[0].gain, 2)}). See Transfers tab.`]);
  const tough = [...new Set(D.squad.map(s => s.el.team))].filter(t => (avgFdr(t, 3) ?? 0) >= 3.8);
  if (tough.length) L.push(['w', `Tough next-3 fixtures for: ${tough.map(t => esc(D.T.get(t).short_name)).join(', ')}.`]);
  const blank = [...new Set(starters.map(s => s.el.team))].filter(t => !fxFor(t, D.nextId).length);
  if (blank.length) L.push(['b', `No fixture in GW${D.nextId} for: ${blank.map(t => esc(D.T.get(t).short_name)).join(', ')}.`]);
  const fell = D.squad.filter(s => s.el.cost_change_event < 0);
  if (fell.length) L.push(['w', `Price falls this GW: ${fell.map(s => esc(s.el.web_name)).join(', ')}.`]);
  D.notes.forEach(n => L.push(['b', esc(n)]));
  if (!L.length) L.push(['', 'No flags raised from the current data.']);
  return L;
}
function captainRank() {
  return D.squad.filter(s => s.pos <= 11).filter(s => risk(s.el) !== 'out')
    .sort((a, b) => (+b.el.ep_next || 0) - (+a.el.ep_next || 0) || (+b.el.form || 0) - (+a.el.form || 0));
}

// ---------- ui helpers ----------
function setStatus(msg, kind = '') { $('#status').innerHTML = `<span class="dot ${kind}"></span>${msg}`; }
function updateStatus() {
  const t = S.fetched._at;
  const stale = S.warn.some(w => /cached/.test(w));
  const when = t ? new Date(t).toLocaleTimeString('en-IE') : '—';
  setStatus(`${S.useOffline ? '<b>Offline data</b> · ' : ''}Last refresh <b>${when}</b>${stale ? ' · partly stale' : ''}`, S.useOffline ? 'stale' : stale ? 'stale' : '');
}
function table(head, rows) {
  return `<div class="scroll"><table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
const kpi = (t, v, s = '') => `<div class="card kpi"><h3>${t}</h3><div class="v">${v}</div><div class="s">${s}</div></div>`;
function countdown(iso) {
  if (!iso) return '—';
  const ms = new Date(iso) - Date.now();
  if (ms <= 0) return 'passed';
  const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5), m = Math.floor(ms % 36e5 / 6e4);
  return `${d}d ${h}h ${m}m`;
}
const riskPill = p => { const r = risk(p); return r === 'out' ? '<span class="pill bad">Out</span>' : r === 'doubt' ? `<span class="pill warn">${p.chance_of_playing_next_round ?? '?'}%</span>` : '<span class="pill good">Fit</span>'; };

// ---------- charts (inline SVG) ----------
function barLine(pts, avg, labels) {
  const w = 700, h = 210, pl = 34, n = pts.length; if (!n) return '<div class="note">No data yet.</div>';
  const max = Math.max(...pts, ...avg.filter(x => x != null), 10) * 1.1, bw = (w - pl - 8) / n;
  const y = v => h - 24 - v / max * (h - 40);
  let s = `<svg viewBox="0 0 ${w} ${h}" width="100%">`;
  for (let i = 0; i <= 4; i++) { const v = max * i / 4; s += `<line x1="${pl}" x2="${w}" y1="${y(v)}" y2="${y(v)}" stroke="#243252"/><text x="2" y="${y(v) + 3}">${Math.round(v)}</text>`; }
  pts.forEach((v, i) => { s += `<rect x="${pl + i * bw + 2}" y="${y(v)}" width="${Math.max(bw - 4, 2)}" height="${h - 24 - y(v)}" rx="3" fill="#00ff87" opacity=".85"><title>GW${labels[i]}: ${v}</title></rect>`; if (n <= 40 && i % Math.ceil(n / 19) === 0) s += `<text x="${pl + i * bw + bw / 2 - 4}" y="${h - 8}">${labels[i]}</text>`; });
  const line = avg.map((v, i) => v == null ? null : `${pl + i * bw + bw / 2},${y(v)}`).filter(Boolean).join(' ');
  s += `<polyline points="${line}" fill="none" stroke="#ffb020" stroke-width="2"/></svg><div class="note">Green bars: your points · Orange line: average manager score</div>`;
  return s;
}
function lineChart(vals, labels, invert) {
  const w = 700, h = 210, pl = 54, n = vals.length; if (n < 2) return '<div class="note">Not enough data yet.</div>';
  const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
  const x = i => pl + i * (w - pl - 12) / (n - 1), y = v => { const f = (v - lo) / span; return 14 + (invert ? f : 1 - f) * (h - 44); };
  let s = `<svg viewBox="0 0 ${w} ${h}" width="100%">`;
  for (let i = 0; i <= 3; i++) { const v = lo + span * i / 3; s += `<line x1="${pl}" x2="${w}" y1="${y(v)}" y2="${y(v)}" stroke="#243252"/><text x="2" y="${y(v) + 3}">${fmtInt(Math.round(v))}</text>`; }
  s += `<polyline fill="none" stroke="#00ff87" stroke-width="2.5" points="${vals.map((v, i) => `${x(i)},${y(v)}`).join(' ')}"/>`;
  vals.forEach((v, i) => { s += `<circle cx="${x(i)}" cy="${y(v)}" r="3" fill="#00ff87"><title>GW${labels[i]}: ${fmtInt(v)}</title></circle>`; if (i % Math.ceil(n / 19) === 0) s += `<text x="${x(i) - 4}" y="${h - 8}">${labels[i]}</text>`; });
  return s + '</svg>';
}

// ---------- tab renderers ----------
function pitchHtml() {
  const starters = D.squad.filter(s => s.pos <= 11), bench = D.squad.filter(s => s.pos > 11);
  const card = s => {
    const r = risk(s.el), pts = s.livePts != null ? s.livePts : s.el.event_points;
    return `<div class="pl ${r === 'out' ? 'flag' : r ? 'doubt' : ''}">${s.c ? '<span class="badge">C</span>' : s.vc ? '<span class="badge" style="background:#9fb3d9">V</span>' : ''}
      <b>${esc(s.el.web_name)}</b><small>${esc(D.T.get(s.el.team).short_name)} · ${esc(fxText(s.el.team, D.nextId))}</small>
      <small>${money(s.el.now_cost)} · ep ${num(s.el.ep_next)}</small><span class="pts">${s.livePts != null ? 'Live ' : ''}${pts ?? '—'}</span></div>`;
  };
  return `<div class="pitch">${[1, 2, 3, 4].map(t => `<div class="row">${starters.filter(s => s.el.element_type === t).map(card).join('')}</div>`).join('')}</div>
    <div class="bench">${bench.map(card).join('')}</div>
    <div class="note">Cards show: next opponent, price, FPL expected points for GW${D.nextId} (ep) and ${D.livePts != null ? 'live' : 'last GW'} points. Captain/vice shown from your last saved GW picks${D.pendingN ? ' with pending transfers applied' : ''}.</div>`;
}
function vOverview() {
  const e = S.entry || {}, eh = (S.manual || S.picks).entry_history || {};
  const gwPts = D.livePts != null ? `${D.livePts} <span class="est">live, excl. auto-subs</span>` : (eh.points != null ? eh.points - (eh.event_transfers_cost || 0) : e.summary_event_points ?? '—');
  return `<div class="grid g4">
    ${kpi('Overall rank', fmtInt(e.summary_overall_rank ?? eh.overall_rank), `${esc(e.player_first_name || '')} ${esc(e.player_last_name || '')} · ${esc(e.name || 'Team')}`)}
    ${kpi('Total points', fmtInt(e.summary_overall_points ?? eh.total_points), `Last GW (${S.picksEvent ?? '—'}) net: ${gwPts}`)}
    ${kpi('Bank / value', `${money(D.bank)}<span class="s"> / ${money(D.value)}</span>`, `Squad value ${money(D.value + D.bank)} total`)}
    ${kpi('Free transfers', `${D.ftLeft} <span class="est">estimated</span>`, `${D.pendingN ? D.pendingN + ' pending · hit risk −' + D.hits : 'none pending'}`)}
    ${kpi(`GW${D.nextId} deadline`, countdown(D.next?.deadline_time), D.next ? new Date(D.next.deadline_time).toLocaleString('en-IE') : 'No upcoming GW')}
    ${kpi('Chips available', D.chipsAvail.length ? D.chipsAvail.length + ' / 4' : 'None', `<span class="mute">${esc(D.chipsAvail.join(', ') || '—')}</span> <span class="est">assumes 2 sets (GW1–19, 20–38)</span>`)}
  </div>
  <div class="grid g2" style="margin-top:14px"><div class="card"><h3>Key insights</h3><ul class="insights">${insights().map(([c, t]) => `<li class="${c}">${t}</li>`).join('')}</ul></div>
  <div class="card"><h3>Your XI</h3>${pitchHtml()}</div></div>`;
}
function vSquad() {
  const rows = D.squad.map(s => { const p = s.el, x = p.expected_goal_involvements_per_90;
    return [esc(D.types[p.element_type]), `${s.pos > 11 ? '<span class="mute">(B)</span> ' : ''}<b>${esc(p.web_name)}</b>${s.c ? ' <span class="pill good">C</span>' : s.vc ? ' <span class="pill">V</span>' : ''}`, esc(D.T.get(p.team).short_name),
      money(p.now_cost), `${money(s.sell.v)}${s.sell.est ? ' <span class="est">est</span>' : ''}`, p.selected_by_percent + '%', p.form, p.points_per_game, p.total_points, num(p.ep_next), x == null ? '<span class="mute">n/a</span>' : num(x, 2), p.minutes, riskPill(p), fdrChips(p.team, D.nextId, 5)]; });
  return `<div class="card"><h3>Full squad</h3>${table(['Pos', 'Player', 'Club', 'Price', 'Sell', 'Own', 'Form', 'PPG', 'Pts', 'ep next', 'xGI/90', 'Mins', 'Status', 'Next 5'], rows)}
  <div class="note">Sell price uses the 50% profit rule from your transfer history; players from your initial squad are estimated from season-start price. ep next = FPL's own expected points. xGI/90 shown only if the API provides it.</div></div>`;
}
function vCaptain() {
  const rows = captainRank().map((s, i) => { const p = s.el, f = avgFdr(p.team, 3);
    return [i + 1, `<b>${esc(p.web_name)}</b>${s.c ? ' <span class="pill good">C</span>' : ''}`, esc(fxText(p.team, D.nextId)), `<b>${num(p.ep_next)}</b>`, p.form, num(f), p.expected_goal_involvements_per_90 == null ? 'n/a' : num(p.expected_goal_involvements_per_90, 2), p.selected_by_percent + '%', riskPill(p)]; });
  return `<div class="card"><h3>Captain options (starting XI)</h3>${table(['#', 'Player', `GW${D.nextId} fixture`, 'ep next', 'Form', 'Avg FDR (3)', 'xGI/90', 'Own', 'Status'], rows)}
  <div class="note">Ranked by FPL's expected points for the next GW (then form). Players flagged Out are excluded. Low ownership among the top options = a differential captain. Double gameweeks: ep_next reflects FPL's own calculation; check the fixture column.</div></div>`;
}
function vTransfers() {
  const sug = transferSuggestions();
  const top = sug.filter(x => x.best.length).sort((a, b) => b.best[0].gain - a.best[0].gain).slice(0, 8);
  const rows = top.map(x => [`<b>${esc(x.s.el.web_name)}</b> <span class="mute">${money(x.s.sell.v)}</span>`, x.best.map(b => `<b>${esc(b.c.web_name)}</b> ${esc(D.T.get(b.c.team).short_name)} ${money(b.c.now_cost)} <span class="up">+${num(b.gain, 2)}</span>`).join('<br>'), riskPill(x.s.el), D.ftLeft > 0 ? '<span class="pill good">free</span>' : `<span class="pill warn">−${HIT} hit</span>`]);
  const pend = (S.transfers || []).filter(t => t.event > (S.manual ? 99 : S.picksEvent));
  return `<div class="grid g4">${kpi('Bank', money(D.bank), 'after pending transfers')}${kpi('Free transfers', `${D.ftLeft}`, '<span class="est">estimated from history</span>')}${kpi('Pending transfers', pend.length, pend.length ? 'applied to squad' : 'none')}</div>
  <div class="card" style="margin-top:14px"><h3>Suggested swaps</h3>${rows.length ? table(['Sell', 'Buy options (model score gain)', 'Status', 'Cost'], rows) : '<div class="note">No clear upgrades found within budget and club limits.</div>'}
  <div class="note">Model score = ${W.ep}×ep_next + ${W.form}×form + ${W.fix}×(3.5 − avg FDR next 3). Candidates: same position, fit, ≥90 mins, within bank + sell price, max 3 per club. This is a ranking aid, not a prediction of points; the hit decision is yours. Price-rise timing is not available from the API.</div></div>
  <div class="card" style="margin-top:14px"><h3>Free-transfer note</h3><div class="note">The public API does not expose free transfers directly. The figure is simulated from your history (1 per GW, bank cap ${MAXFT}, chips GW don't consume). Rule changes (e.g. bonus transfers) are not modelled, so verify in-app.</div></div>`;
}
function vFixtures() {
  const mine = new Map(); D.squad.forEach(s => mine.set(s.el.team, (mine.get(s.el.team) || 0) + 1));
  const teams = [...D.T.values()].map(t => ({ t, a: avgFdr(t.id, 5) })).sort((a, b) => (a.a ?? 9) - (b.a ?? 9));
  const rows = teams.map(({ t, a }) => [`<b>${esc(t.short_name)}</b>${mine.has(t.id) ? ` <span class="pill good">${mine.get(t.id)}</span>` : ''}`, a == null ? '—' : num(a, 2), fdrChips(t.id, D.nextId, 5)]);
  return `<div class="card"><h3>Fixture difficulty · GW${D.nextId}–${Math.min(D.nextId + 4, 38)} (easiest first)</h3>${table(['Team', 'Avg FDR', 'Fixtures'], rows)}
  <div class="note">FDR is the FPL official difficulty rating. Green badge = number of your players from that club. Empty "–" = blank gameweek; two chips = double gameweek.</div></div>`;
}
function vPrices() {
  const rows = D.squad.map(s => { const p = s.el, net = p.transfers_in_event - p.transfers_out_event;
    return [`<b>${esc(p.web_name)}</b>`, money(p.now_cost), p.cost_change_event ? `<span class="${p.cost_change_event > 0 ? 'up' : 'down'}">${p.cost_change_event > 0 ? '+' : ''}${p.cost_change_event / 10}</span>` : '—', p.cost_change_start ? (p.cost_change_start / 10).toFixed(1) : '—', fmtInt(net), p.selected_by_percent + '%']; });
  const els = S.boot.elements, topNet = k => [...els].sort((a, b) => k * ((b.transfers_in_event - b.transfers_out_event) - (a.transfers_in_event - a.transfers_out_event))).slice(0, 8);
  const mini = l => table(['Player', 'Price', 'Net transfers GW'], l.map(p => [esc(p.web_name), money(p.now_cost), fmtInt(p.transfers_in_event - p.transfers_out_event)]));
  return `<div class="card"><h3>Your players</h3>${table(['Player', 'Price', 'Δ this GW (£m)', 'Δ season (£m)', 'Net transfers this GW', 'Own'], rows)}</div>
  <div class="grid g2" style="margin-top:14px"><div class="card"><h3>Most net transferred in</h3>${mini(topNet(1))}</div><div class="card"><h3>Most net transferred out</h3>${mini(topNet(-1))}</div></div>
  <div class="note">Not available: the official API provides no price-change predictions. Net transfers this GW are shown as a rough indicator only; no timing or probability is implied.</div>`;
}
function vHistory() {
  const h = D.hist, ev = new Map((S.boot.events || []).map(e => [e.id, e]));
  if (!h.length) return '<div class="empty">No gameweek history yet.</div>';
  const net = h.map(g => g.points - g.event_transfers_cost), best = h.reduce((a, b) => b.points > a.points ? b : a), worst = h.reduce((a, b) => b.points < a.points ? b : a);
  const chips = (S.history.chips || []).map(c => `<span class="pill">GW${c.event} ${esc(c.name)}</span>`).join(' ') || '<span class="mute">None used</span>';
  const past = (S.history.past || []).map(p => [esc(p.season_name), fmtInt(p.total_points), fmtInt(p.rank)]);
  return `<div class="grid g4">${kpi('Best GW', best.points, 'GW' + best.event)}${kpi('Worst GW', worst.points, 'GW' + worst.event)}${kpi('Avg points/GW', num(h.reduce((a, g) => a + g.points, 0) / h.length), 'gross')}${kpi('Transfer hits', '−' + h.reduce((a, g) => a + g.event_transfers_cost, 0), `${h.reduce((a, g) => a + g.event_transfers, 0)} transfers made`)}</div>
  <div class="grid g2" style="margin-top:14px"><div class="card"><h3>Points per GW vs average</h3>${barLine(h.map(g => g.points), h.map(g => ev.get(g.event)?.average_entry_score ?? null), h.map(g => g.event))}</div>
  <div class="card"><h3>Overall rank</h3>${lineChart(h.map(g => g.overall_rank), h.map(g => g.event), true)}<div class="note">Higher on the chart = better rank.</div></div></div>
   ${projCard()}
  <div class="card" style="margin-top:14px"><h3>Chips used</h3>${chips}</div>
  <div class="card" style="margin-top:14px"><h3>Gameweek log</h3>${table(['GW', 'Pts', 'Net', 'Avg', 'GW rank', 'Overall rank', 'Transfers', 'Hit', 'Bench pts'], h.slice().reverse().map((g, i) => [g.event, g.points, net[h.length - 1 - i], ev.get(g.event)?.average_entry_score ?? '—', fmtInt(g.rank), fmtInt(g.overall_rank), g.event_transfers, g.event_transfers_cost ? '−' + g.event_transfers_cost : '—', g.points_on_bench]))}</div>
  ${past.length ? `<div class="card" style="margin-top:14px"><h3>Past seasons</h3>${table(['Season', 'Points', 'Rank'], past)}</div>` : ''}`;
}
function vData() {
  const f = Object.entries(S.fetched).filter(([k]) => k !== '_at').map(([k, v]) => [k, v.t ? new Date(v.t).toLocaleTimeString('en-IE') : (v.offline ? 'offline file' : '—'), v.stale ? `<span class="pill warn">stale: ${esc(v.err)}</span>` : '<span class="pill good">ok</span>']);
  return `<div class="grid g2"><div class="card"><h3>Source status</h3>${table(['Resource', 'Fetched', 'State'], f)}<div class="note">Server cache TTLs: bootstrap 5 min, fixtures 10 min, entry/picks 2 min, history/transfers 5 min, live 1 min. On API failure the last cached copy is served and flagged stale.</div></div>
  <div class="card"><h3>Offline / manual fallback</h3>
  <div class="note">Load a snapshot JSON (saved from this page) or individual API files (bootstrap-static, fixtures, entry, history, transfers, picks).</div>
  <p><button class="btn" id="snap">⬇ Download snapshot</button> <label class="btn">⬆ Load files<input type="file" id="files" multiple accept=".json" hidden></label> <button class="btn" id="live">↺ Back to live</button></p>
  <div class="note">Manual squad entry (needs bootstrap data). One name per line: first 11 starters, then 4 bench. Add (C) or (V). Name must match FPL "web name", e.g. Haaland.</div>
  <textarea id="manual" placeholder="Raya\nSaliba\n…"></textarea>
  <p><input id="mbank" placeholder="Bank £m (e.g. 0.5)" style="min-width:140px"> <button class="btn primary" id="mgo">Use this squad</button></p><div id="mmsg" class="note"></div></div></div>`;
}
// ---------- Top scorers & hidden gems tab ----------
// Streak = consecutive most-recent gameweeks with >= SC.minRet points. "On streak" needs >= SC.streakLen.
// Hidden gem = fit, <SC.gemOwn% owned, >= SC.gemMins minutes, ranked by within-position percentile of
// xGI/90 (40%), form (30%) and FPL ep_next (30%).
const SC = { minRet: 5, streakLen: 3, gemOwn: 10, gemMins: 270, topN: 10, conc: 4, wX: 0.4, wF: 0.3, wE: 0.3 };

function scNum(x) { const v = parseFloat(x); return Number.isFinite(v) ? v : 0; }
function scPct(arr, v) { if (!arr.length) return 0; let c = 0; for (const x of arr) if (x <= v) c++; return c / arr.length; }
function scGw(h) { // collapse per-fixture rows (double gameweeks) into one total per gameweek
  const m = new Map();
  for (const r of h || []) m.set(r.round, (m.get(r.round) || 0) + (r.total_points || 0));
  return [...m.entries()].sort((a, b) => a[0] - b[0]);
}
function scStreak(h) {
  const g = scGw(h);
  let n = 0;
  for (let i = g.length - 1; i >= 0 && g[i][1] >= SC.minRet; i--) n++;
  return { n, last: g.slice(-5) };
}
function scPool(B) {
  const pool = B.elements.filter(p => p.status === 'a' && p.minutes >= SC.gemMins);
  const dist = {};
  for (const p of pool) {
    const d = dist[p.element_type] || (dist[p.element_type] = { x: [], f: [], e: [] });
    if (p.expected_goal_involvements_per_90 != null) d.x.push(scNum(p.expected_goal_involvements_per_90));
    d.f.push(scNum(p.form)); d.e.push(scNum(p.ep_next));
  }
  return { pool, dist };
}
function scXPct(p, dist) {
  if (p.expected_goal_involvements_per_90 == null) return null;
  const d = dist[p.element_type];
  return d && d.x.length ? scPct(d.x, scNum(p.expected_goal_involvements_per_90)) : null;
}
function scGems(B, ctx) {
  return ctx.pool.filter(p => scNum(p.selected_by_percent) < SC.gemOwn).map(p => {
    const d = ctx.dist[p.element_type], px = scXPct(p, ctx.dist);
    const wx = px == null ? 0 : SC.wX, tot = wx + SC.wF + SC.wE;
    const score = (wx * (px || 0) + SC.wF * scPct(d.f, scNum(p.form)) + SC.wE * scPct(d.e, scNum(p.ep_next))) / tot;
    return { p, score, px };
  }).sort((a, b) => b.score - a.score).slice(0, SC.topN);
}
async function scLoad(ids) {
  S.elHist = S.elHist || {};
  if (S.scLoading) return;
  const q = ids.filter(id => !(id in S.elHist));
  if (!q.length) return;
  S.scLoading = true;
  const worker = async () => {
    while (q.length) {
      const id = q.shift();
      try { const r = await api('element' + id, '/element/' + id); S.elHist[id] = r.data?.history || []; }
      catch { S.elHist[id] = null; } // cached as failed so a failure cannot loop; use the reload button
    }
  };
  await Promise.all(Array.from({ length: SC.conc }, worker));
  S.scLoading = false;
  if (S.tab === 'scorers') render();
}
function scStreakCells(id) {
  const h = (S.elHist || {})[id];
  if (h === undefined) return ['<span class="mute">loading…</span>', '<span class="mute">…</span>'];
  if (h === null) return ['<span class="mute">n/a</span>', '<span class="mute">n/a</span>'];
  const s = scStreak(h);
  const chips = s.last.map(([gw, pts]) => `<span class="pill ${pts >= SC.minRet ? 'good' : ''}" title="GW${gw}">${pts}</span>`).join(' ');
  const state = s.n >= SC.streakLen ? `<span class="pill good">On streak · ${s.n} GWs</span>`
    : s.n === 2 ? '<span class="pill">Building · 2 GWs</span>'
    : s.n === 1 ? '<span class="pill">Single return</span>'
    : '<span class="mute">Cold</span>';
  return [state, chips];
}
function vScorers() {
  const B = S.boot, T = new Map(B.teams.map(t => [t.id, t])), ty = new Map((B.element_types || []).map(t => [t.id, t.singular_name_short]));
  const cur = (B.events || []).find(e => e.is_current);
  const owned = new Set((D?.squad || []).map(s => s.el.id));
  const ctx = scPool(B);
  const top = B.elements.filter(p => (p.event_points || 0) > 0)
    .sort((a, b) => b.event_points - a.event_points || (b.bps || 0) - (a.bps || 0)).slice(0, SC.topN);
  const gems = scGems(B, ctx);
  scLoad([...new Set([...top.map(p => p.id), ...gems.map(g => g.p.id)])]);

  const mine = p => owned.has(p.id) ? ' <span class="pill good">In squad</span>' : '';
  const base = p => [`<b>${esc(p.web_name)}</b>${mine(p)}`, esc(ty.get(p.element_type) || ''), esc(T.get(p.team)?.short_name || ''), money(p.now_cost), p.selected_by_percent + '%'];
  const xg = p => p.expected_goal_involvements_per_90 == null ? '<span class="mute">n/a</span>' : num(p.expected_goal_involvements_per_90, 2);

  const rows1 = top.map((p, i) => {
    const [st, ch] = scStreakCells(p.id), px = scXPct(p, ctx.dist);
    const data = px == null ? '<span class="mute">n/a</span>'
      : px >= 0.75 ? '<span class="pill good">Backed by xGI</span>'
      : px <= 0.4 ? '<span class="pill warn">Likely overperforming</span>' : '<span class="pill">Neutral</span>';
    return [i + 1, ...base(p), `<b>${p.event_points}</b>`, st, ch, xg(p), data, riskPill(p)];
  });
  const rows2 = gems.map((g, i) => {
    const p = g.p, [st, ch] = scStreakCells(p.id);
    return [i + 1, ...base(p), p.form, xg(p), num(p.ep_next), esc(fxText(p.team, D?.nextId ?? (B.events.find(e => e.is_next)?.id))), st, ch, `<b>${num(g.score * 100, 0)}</b>`, riskPill(p)];
  });
  const h1 = ['#', 'Player', 'Pos', 'Club', 'Price', 'Own', `GW${cur?.id ?? ''} pts`, 'Streak', 'Last 5 GWs', 'xGI/90', 'Data check', 'Status'];
  const h2 = ['#', 'Player', 'Pos', 'Club', 'Price', 'Own', 'Form', 'xGI/90', 'ep next', 'Next fixture', 'Streak', 'Last 5 GWs', 'Gem score', 'Status'];
  const loading = S.scLoading ? ' <span class="est">loading streak data…</span>' : '';
  return `<div class="card"><h3>Top ${SC.topN} scorers · GW${cur?.id ?? '—'}${loading}</h3>
    ${rows1.length ? table(h1, rows1) : '<div class="note">No points recorded yet this gameweek.</div>'}
    <div class="note">Streak = consecutive latest gameweeks with ${SC.minRet}+ points; "On streak" needs ${SC.streakLen}+. Data check compares the player's xGI/90 with others in the same position (≥${SC.gemMins} mins): top quarter = backed by underlying numbers, bottom 40% = this week may be luck. Streak data comes from FPL's per-player history and loads after the tab opens.
    <button class="btn" onclick="S.elHist={};S.scLoading=false;render()">↻ Reload streak data</button></div></div>
  <div class="card" style="margin-top:14px"><h3>Hidden gems · low ownership, strong data</h3>
    ${rows2.length ? table(h2, rows2) : '<div class="note">No candidates found.</div>'}
    <div class="note">Fit players under ${SC.gemOwn}% owned with ≥${SC.gemMins} minutes, ranked within their position by ${SC.wX * 100}% xGI/90, ${SC.wF * 100}% form and ${SC.wE * 100}% FPL ep_next (gem score 0–100). A gem with form below its xGI/90 may be due returns; one with a live streak is already delivering. xGI/90 shows "n/a" if the API does not provide it. This is a ranking aid, not a forecast.</div></div>`;
}

// ---------- Projected end-of-season rank (estimate) ----------
// Points: current total + remaining GWs x (average manager score + your assumed edge over average).
// Rank: your gap to the cumulative average mapped through a bell curve whose spread is calibrated from your own
// past (gap, rank) pairs, then anchored to your current rank. A rough model, not a forecast of other managers.
const PJ = { last: 6, shrink: 8, minGw: 4, season: 38 };
function pjPhi(z) {
  const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}
function pjInv(p) { // inverse normal CDF (Acklam)
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239],
    b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572],
    c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783],
    d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  p = Math.min(1 - 1e-12, Math.max(1e-12, p));
  let q, r;
  if (p < 0.02425) { q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 0.97575) { q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  q = p - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
const pjMean = a => a.reduce((s, x) => s + x, 0) / a.length;
const pjSd = a => { const m = pjMean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(a.length - 1, 1)); };
const fmtRank = r => r == null ? '—' : r >= 1e6 ? (r / 1e6).toFixed(2) + 'm' : r >= 1e3 ? (Math.round(r / 100) / 10) + 'k' : String(Math.round(r));
const pjSigned = x => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(1);

function pjModel() {
  const B = S.boot, ev = new Map((B.events || []).map(e => [e.id, e]));
  const rows = (D.hist || []).filter(g => ev.get(g.event)?.finished && ev.get(g.event).average_entry_score > 0);
  const n = rows.length;
  if (n < PJ.minGw) return { err: `Too early: this needs at least ${PJ.minGw} finished gameweeks (you have ${n}).` };
  let A = 0; const gap = [], delta = [], avgs = [];
  for (const g of rows) {
    const a = ev.get(g.event).average_entry_score; A += a; avgs.push(a);
    gap.push(g.total_points - A); delta.push(g.points - g.event_transfers_cost - a);
  }
  const shr = n / (n + PJ.shrink), central = (0.5 * pjMean(delta) + 0.5 * pjMean(delta.slice(-PJ.last))) * shr, se = pjSd(delta) / Math.sqrt(n);
  const dl = { cautious: central - se, central, optimistic: central + se };
  const last = rows[n - 1], rem = PJ.season - last.event, fAvg = pjMean(avgs);
  const pts = {}; for (const k in dl) pts[k] = last.total_points + rem * (fAvg + dl[k]);
  const N = B.total_players, G0 = gap[n - 1];
  let cal = null;
  if (N > 0) {
    const pr = [];
    rows.forEach((g, i) => { if (!g.overall_rank) return; const z = pjInv(1 - (g.overall_rank - 0.5) / N), s = gap[i] / z; if (Math.abs(z) > 0.4 && s > 0) pr.push({ k: g.event, s }); });
    if (pr.length >= 2) {
      const ls = pr.map(r => Math.log(r.s)), lk = pr.map(r => Math.log(r.k));
      let p = 0.5;
      if (pr.length >= 5) { const mx = pjMean(lk), my = pjMean(ls), sxx = lk.reduce((s, x) => s + (x - mx) ** 2, 0); if (sxx > 1e-6) p = Math.min(1, Math.max(0.5, lk.reduce((s, x, i) => s + (x - mx) * (ls[i] - my), 0) / sxx)); }
      cal = { p, c: Math.exp(pjMean(ls.map((v, i) => v - p * lk[i]))), used: pr.length };
    }
  }
  let rank = null, paths = null;
  if (cal) {
    let off = 0;
    if (last.overall_rank) off = pjInv(1 - (last.overall_rank - 0.5) / N) - G0 / (cal.c * Math.pow(last.event, cal.p));
    const rankAt = (G, k) => Math.max(1, Math.min(N, N * (1 - pjPhi(G / (cal.c * Math.pow(k, cal.p)) + off))));
    paths = {}; rank = {};
    for (const key in dl) {
      const o = [[last.event, last.overall_rank || rankAt(G0, last.event)]];
      for (let k = last.event + 1; k <= PJ.season; k++) o.push([k, rankAt(G0 + (k - last.event) * dl[key], k)]);
      paths[key] = o; rank[key] = o[o.length - 1][1];
    }
  }
  return { n, last, rem, dl, pts, rank, paths, cal, N, act: rows.filter(g => g.overall_rank).map(g => [g.event, g.overall_rank]) };
}
function pjChart(act, paths) {
  const w = 700, h = 260, pl = 58, pr = 14, pt = 14, pb = 28;
  const all = [...act.map(a => a[1]), ...Object.values(paths).flat().map(p => p[1])].filter(v => v > 0);
  const lo = Math.log10(Math.min(...all)), hi = Math.log10(Math.max(...all)), sp = (hi - lo) || 1, L0 = lo - sp * 0.06, L1 = hi + sp * 0.06;
  const k0 = act[0][0], x = k => pl + (k - k0) / ((PJ.season - k0) || 1) * (w - pl - pr), y = r => pt + (Math.log10(r) - L0) / (L1 - L0) * (h - pt - pb);
  let s = `<svg viewBox="0 0 ${w} ${h}" width="100%">`;
  for (let e = Math.floor(L0); e <= Math.ceil(L1); e++) for (const m of [1, 2, 5]) { const v = m * Math.pow(10, e); if (Math.log10(v) < L0 || Math.log10(v) > L1) continue; s += `<line x1="${pl}" x2="${w - pr}" y1="${y(v)}" y2="${y(v)}" stroke="#243252"/><text x="2" y="${y(v) + 3}">${fmtRank(v)}</text>`; }
  const step = Math.max(1, Math.ceil((PJ.season - k0) / 12));
  for (let k = k0; k <= PJ.season; k += step) s += `<text x="${x(k) - 4}" y="${h - 8}">${k}</text>`;
  const lowP = paths.cautious, highP = paths.optimistic;
  s += `<polygon fill="#9fb3d9" opacity=".14" points="${[...lowP, ...highP.slice().reverse()].map(p => `${x(p[0])},${y(p[1])}`).join(' ')}"/>`;
  s += `<polyline fill="none" stroke="#9fb3d9" stroke-width="1.5" stroke-dasharray="2 3" points="${lowP.map(p => `${x(p[0])},${y(p[1])}`).join(' ')}"/>`;
  s += `<polyline fill="none" stroke="#9fb3d9" stroke-width="1.5" stroke-dasharray="2 3" points="${highP.map(p => `${x(p[0])},${y(p[1])}`).join(' ')}"/>`;
  s += `<polyline fill="none" stroke="#ffb020" stroke-width="2" stroke-dasharray="6 4" points="${paths.central.map(p => `${x(p[0])},${y(p[1])}`).join(' ')}"/>`;
  s += `<polyline fill="none" stroke="#00ff87" stroke-width="2.5" points="${act.map(p => `${x(p[0])},${y(p[1])}`).join(' ')}"/>`;
  act.forEach(p => { s += `<circle cx="${x(p[0])}" cy="${y(p[1])}" r="2.5" fill="#00ff87"><title>GW${p[0]}: ${fmtInt(p[1])}</title></circle>`; });
  for (const [key, col] of [['cautious', '#9fb3d9'], ['central', '#ffb020'], ['optimistic', '#9fb3d9']]) { const e = paths[key][paths[key].length - 1]; s += `<circle cx="${x(e[0])}" cy="${y(e[1])}" r="3" fill="${col}"><title>GW${e[0]} ${key}: ~${fmtRank(e[1])}</title></circle>`; }
  return s + '</svg>';
}
function projCard() {
  let m; try { m = pjModel(); } catch (e) { m = { err: 'Could not build a projection from this data.' }; }
  const head = '<h3>Projected end-of-season rank <span class="est">estimate</span></h3>';
  if (m.err) return `<div class="card" style="margin-top:14px">${head}<div class="note">${esc(m.err)}</div></div>`;
  const kp = `<div class="grid g4">${kpi('Projected total points', fmtInt(Math.round(m.pts.central)), `range ${fmtInt(Math.round(m.pts.cautious))} – ${fmtInt(Math.round(m.pts.optimistic))}`)}
    ${kpi('Projected final rank', m.rank ? '~' + fmtRank(m.rank.central) : 'n/a', m.rank ? `range ${fmtRank(m.rank.optimistic)} – ${fmtRank(m.rank.cautious)}` : 'needs more gameweeks')}
    ${kpi('Assumed edge vs average', pjSigned(m.dl.central) + ' / GW', `range ${pjSigned(m.dl.cautious)} to ${pjSigned(m.dl.optimistic)}`)}
    ${kpi('Based on', m.n + ' finished GWs', `${m.rem} to play · last ${Math.min(PJ.last, m.n)} weighted`)}</div>`;
  const chart = m.paths ? `${pjChart(m.act, m.paths)}<div class="note">Log scale, better rank higher up. Green: actual · Orange dashed: central projection · Grey dotted band: cautious to optimistic.</div>`
    : '<div class="note">The rank chart needs more gameweeks where your rank clearly differs from the middle of the field. The points projection above still applies.</div>';
  return `<div class="card" style="margin-top:14px">${head}${kp}<div style="margin-top:10px">${chart}</div>
    <div class="note">How it works: your total is projected as the average manager's score plus your edge per gameweek (an average of your season and recent form, pulled towards zero while the sample is small). The range is one standard error either side. Rank maps your gap to the average manager through a bell curve calibrated on your own past ranks${m.cal ? ` (${m.cal.used} gameweeks used)` : ''} and anchored to your current rank. It cannot see chips, injuries, transfers or how other managers will score, and the rank is the roughest part. Treat it as a guide, not a prediction.</div></div>`;
}

const VIEWS = { scorers: vScorers, overview: vOverview, squad: vSquad, captain: vCaptain, transfers: vTransfers, fixtures: vFixtures, prices: vPrices, history: vHistory, data: vData };

function render() {
  $('#tabs').innerHTML = TABS.map(([k, l]) => `<button class="${S.tab === k ? 'on' : ''}" data-t="${k}">${l}</button>`).join('');
  $('#banners').innerHTML = (S.useOffline ? '<div class="banner info">Offline mode: showing data you loaded manually. No live requests are made.</div>' : '') +
    S.warn.map(w => `<div class="banner ${/cached/.test(w) ? '' : 'err'}">${esc(w)}</div>`).join('');
  updateStatus();
  const v = $('#view');
  if (!D && S.tab !== 'data') {
    v.innerHTML = `<div class="empty">${S.boot ? 'Could not build your squad (missing picks). Check the manager ID or use the fallback in <b>Data &amp; fallback</b>.' : 'No data yet. Load your manager ID, or use the offline fallback.'}</div>`;
    return;
  }
  try { v.innerHTML = S.tab === 'data' ? vData() : VIEWS[S.tab](); } catch (e) { v.innerHTML = `<div class="banner err">Render error: ${esc(e.message)}</div>`; console.error(e); }
  if (S.tab === 'data') bindData();
}

// ---------- fallback handlers ----------
function bindData() {
  $('#snap')?.addEventListener('click', () => {
    const snap = { bootstrap: S.boot, fixtures: S.fixtures, entry: S.entry, history: S.history, transfers: S.transfers, picks: S.picks };
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(snap)], { type: 'application/json' }));
    a.download = 'fpl-snapshot-' + new Date().toISOString().slice(0, 10) + '.json'; a.click();
  });
  $('#files')?.addEventListener('change', async e => {
    for (const f of e.target.files) {
      try {
        const j = JSON.parse(await f.text());
        if (j.bootstrap || j.picks && j.fixtures) Object.assign(S.offline, j);
        else if (j.elements && j.teams) S.offline.bootstrap = j;
        else if (Array.isArray(j) && j[0]?.team_h_difficulty != null) S.offline.fixtures = j;
        else if (j.current && j.chips) S.offline.history = j;
        else if (Array.isArray(j)) S.offline.transfers = j;
        else if (j.picks) S.offline.picks = j;
        else if (j.summary_overall_rank !== undefined || j.player_first_name) S.offline.entry = j;
        else S.warn.push(`${f.name}: unrecognised file`);
      } catch (err) { S.warn.push(`${f.name}: invalid JSON`); }
    }
    S.useOffline = true; S.manual = null; refresh();
  });
  $('#live')?.addEventListener('click', () => { S.useOffline = false; S.manual = null; refresh(); });
  $('#mgo')?.addEventListener('click', () => {
    const B = S.boot || S.offline.bootstrap; const msg = $('#mmsg');
    if (!B) { msg.textContent = 'Load bootstrap data first (live or file).'; return; }
    S.boot = B;
    const lines = $('#manual').value.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length !== 15) { msg.textContent = `Need exactly 15 players, got ${lines.length}.`; return; }
    const picks = [], bad = [];
    lines.forEach((l, i) => {
      const c = /\(C\)/i.test(l), v = /\(V\)/i.test(l), n = l.replace(/\((C|V)\)/ig, '').trim().toLowerCase();
      const el = B.elements.find(e => e.web_name.toLowerCase() === n) || B.elements.find(e => e.second_name.toLowerCase() === n);
      if (!el) { bad.push(l); return; }
      picks.push({ element: el.id, position: i + 1, multiplier: i > 10 ? 0 : c ? 2 : 1, is_captain: c, is_vice_captain: v });
    });
    if (bad.length) { msg.textContent = 'Not found: ' + bad.join(', '); return; }
    S.manual = { picks, entry_history: { bank: Math.round((parseFloat($('#mbank').value) || 0) * 10), value: 0 } };
    S.picksEvent = null; derive(); S.tab = 'overview'; render();
  });
}

// ---------- boot ----------
function schedule() {
  clearInterval(timer);
  const ms = +$('#auto').value;
  if (ms && !S.useOffline) timer = setInterval(() => { if (!document.hidden && parseId($('#mid').value)) refresh(); }, ms);
}
document.addEventListener('DOMContentLoaded', () => {
  $('#mid').value = localStorage.getItem('fpl_id') || '';
  $('#idform').addEventListener('submit', e => { e.preventDefault(); S.useOffline = false; refresh(); schedule(); });
  $('#refresh').addEventListener('click', refresh);
  $('#auto').addEventListener('change', schedule);
  $('#tabs').addEventListener('click', e => { const t = e.target.closest('button')?.dataset.t; if (t) { S.tab = t; render(); } });
  render();
  if ($('#mid').value) { refresh(); schedule(); }
});
