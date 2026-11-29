#!/usr/bin/env node
/* models.js — each seat's own model chain: a primary and ordered fallbacks, set per agent, with automatic failover.
 *
 * The chain lives in company/model-policy.json `seats.<station agent id>.chain`: an ordered list of
 * { provider, model, effort? }, the first entry is the primary. A seat with a chain runs, for both its roster model
 * (POST /api/agent/model) and its routines (POST /api/cron/update), on the FIRST entry that can run right now:
 *   - the model is on the allowed list (company/model-policy.json allowed);
 *   - its provider is connected on the station (GET /api/providers `configured`);
 *   - its subscription is open to routines (pacer.js: Claude over its pacing line / 5-hour window / usage-limit error,
 *     MiniMax out of its window; `claudeReserve` keeps a seat on Claude past the daily line, as the CEO scope does);
 *   - a metered provider (DeepSeek, any pay-per-use provider) is not near the station's daily rail and has credit;
 *   - the seat's last run on it was not held by a budget cap (runs.jsonl reason "budget"), and the seat's last
 *     `errorsInARow` runs on it were not all provider errors (runs.jsonl reason "error" with a provider-side code or
 *     message). An error or budget hold lasts `errorHoldMin`, then the entry is tried again. A delegated worker run
 *     (parentRunId) that the host stopped (its dispatch slice ran out, its lead was cancelled, it stalled: reason
 *     "cancelled") is left out of both; a worker run that hit a real provider error counts like any other run.
 * The virtual entry `openrouter/free` (docs/FREE-MODELS.md; lib/free-models.js) is the free-model fallback, meant as the
 * LAST entry: it can run when model-policy.json allows it, the company has secrets/openrouter-key, the free-model list
 * (company/state/free-models.json) is recent, and OpenRouter's daily free limit was not hit today; it then RESOLVES to one
 * real free model (house-ranking lower bound first, else the list's default order, skipping one that just had a provider
 * error) and the seat is set to that id, so its runs and their grading name the real model. A free model is never
 * metered (no spend rail). When the resolved model changes (it failed, a better one ranks first) the seat is re-set.
 * Moving DOWN off an entry that cannot run happens at the next tick. Moving back UP waits until the better entry has
 * been able to run for `recoverAfterMin` and the seat has not moved for `upAtMostEveryMin` (hysteresis). A seat in a
 * run is never switched until the run ends. Numbers: model-policy.json `failover` (defaults below); mode "shadow" logs
 * what it would do and changes nothing.
 * Every move is logged in company/work/dispatch-log.md (MODELS ...) and company/state/model-moves.jsonl. When a seat has
 * to fall to the LAST entry of its chain, its manager gets an OPEN handoff (the CEO seat: one owner notice).
 * The pacer (pacer.js) leaves the routines of a seat with a chain alone; its routing table still runs every other
 * routine. StarNet's station-wide fallback chain (GET/POST /api/fallback/chain, Settings > Models) stays the final
 * backstop for a single run whose model fails mid-run; this tool never writes it.
 *
 *   node company/tools/models.js show [--seat <id|name>] [--json]      every seat: primary, chain, what it runs now and why
 *   node company/tools/models.js set <seat> --primary p/m [--effort high] --by <name> [--approved "<who>, <where>"]
 *   node company/tools/models.js chain <seat> --set "p/m,p/m@low,…" | --add p/m [--at N] | --remove p/m  --by <name> [--approved ...]
 *   node company/tools/models.js check [--json]                         every chain entry allowed and connected; exit 1 if not
 *   node company/tools/models.js routable [--json]                      which models scoped routing may pick by itself
 *   node company/tools/models.js routable <provider/model[*]> on|off --by owner [--why ".."]   the owner's switch (owner only)
 *   node company/tools/models.js tick [--dry] [--json]                  one failover pass (the dispatcher runs it through pacer.js)
 *   node company/tools/models.js selftest
 * Who may change a chain (hire.js remodel rules): the owner acts directly. Anyone else names who decided in --approved
 * (the seat's manager or the people holder), never for the CEO seat, the CEO also for a needsCeoApproval model, and the
 * self-governance level for `models` (company/state/governance.json) must allow it (approve = exit 3, owner question).
 * Owner of this tool: the people function holder. Never prints a key.
 */
'use strict';
const fs = require('fs'), path = require('path'), http = require('http');
const co = require('./lib/company');
const REF = require('./lib/refusal');
const gov = require('./lib/governance');
const mm = require('./lib/models-money');
const FM = require('./lib/free-models');   // the virtual entry openrouter/free (docs/FREE-MODELS.md)

const MIN = 60e3, HOUR = 3600e3;
const REL = {
  policy: 'company/model-policy.json', loops: 'company/tools/loops.json', company: 'company/company.json',
  state: 'company/state/models-state.json', moves: 'company/state/model-moves.jsonl', dispatchLog: 'company/work/dispatch-log.md',
  runs: '.starnet-data/workspaces/runs.jsonl', roster: '.starnet-data/workspaces/agent.roster.json', handoffs: 'company/work/handoffs',
  staffLog: 'company/hiring/staff-log.md', sprintEffort: 'company/state/sprint-effort.json',
};
// a provider the station has not finished checking since it started (StarNet: "checking local sign-in"; status
// unavailable while it probes): not a reason to move a seat for the first SETTLE_MIN minutes
const SETTLING_RE = /\bchecking\b|\bstarting\b|\bwarming\b|\bpending\b|status unavailable/i;
const SETTLE_MIN = 10;
const FAILOVER = { mode: 'live', errorsInARow: 3, errorHoldMin: 60, recoverAfterMin: 30, upAtMostEveryMin: 60 };
const MAX_CHAIN = 8;
const SUBS = ['claude-cli', 'custom'];
const NAMES = { 'claude-cli': 'Claude', custom: 'MiniMax', deepseek: 'DeepSeek', openrouter: 'OpenRouter', 'kimi-key': 'Kimi Code' };
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
// a run that ended for a reason on the provider's side, not the agent's
const PROVIDER_CODES = ['auth', 'billing', 'quota_exhausted', 'rate_limit', 'rate_limited', 'server_error', 'provider_error', 'provider_unavailable', 'network', 'unreachable', 'tls_certificate', 'timeout', 'overloaded', 'upstream', 'model_not_found', 'model_unavailable', 'model_unsuitable', 'model_no_tools', 'template_refusal', 'endpoint_mismatch', 'call_too_expensive', 'local_memory', 'local_timeout', 'concurrency_limit'];
const PROVIDER_RE = /\bhttp\s*(40[1238]|429|5\d\d)\b|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|timed? ?out|rate.?limit|overloaded|unavailable|unauthori[sz]ed|invalid api key|insufficient[_ ]balance|quota|usage limit|not connected|no key|credential|network error|upstream/i;

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return d; } };
// the owner's line when a crew member falls to the last AI in their list (the chain and the reasons ride in technical)
function fallbackNotice(name) { return name + ' is working on a backup AI because the usual ones are unavailable right now; they switch back by themselves.'; }
function writeJson(f, obj) { fs.mkdirSync(path.dirname(f), { recursive: true }); const txt = JSON.stringify(obj, null, 1) + '\n'; const tmp = f + '.tmp-' + process.pid; fs.writeFileSync(tmp, txt); fs.renameSync(tmp, f); try { require('./provenance.js').wrote(f, txt, 'models.js'); } catch (_) {} }   // locked-watch.js: this tool's own write
const keyOf = e => e.provider + '/' + e.model;
const label = e => e ? keyOf(e) + (e.effort ? ' (' + e.effort + ')' : '') : 'nothing';
const z = n => String(n).padStart(2, '0');
function hm(ms) { const p = mm.zoneParts(ms, co.TZ); return z(p.hour) + ':' + z(p.minute); }
function stamp(ms) { const p = mm.zoneParts(ms, co.TZ); return p.date + ' ' + z(p.hour) + ':' + z(p.minute); }

/* "p/m", "p/m@effort" or {provider, model, effort} -> entry (null when unreadable) */
function parseEntry(x) {
  if (x && typeof x === 'object') {
    const provider = String(x.provider || '').trim(), model = String(x.model || '').trim(), effort = x.effort ? String(x.effort).trim() : '';
    return provider && model ? Object.assign({ provider, model }, effort ? { effort } : {}) : null;
  }
  const s = String(x || '').trim(); const i = s.indexOf('/'); if (i <= 0) return null;
  let model = s.slice(i + 1), effort = '';
  const at = model.lastIndexOf('@'); if (at > 0) { effort = model.slice(at + 1); model = model.slice(0, at); }
  return model ? Object.assign({ provider: s.slice(0, i), model }, effort ? { effort } : {}) : null;
}
const parseList = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean).map(parseEntry);

/* A run on the provider's side: the seat can't run on that model (counted by tick). */
function providerError(r) {
  if (!r || r.reason !== 'error') return false;
  return PROVIDER_CODES.includes(String(r.failureCode || '')) || PROVIDER_RE.test(String(r.error || ''));
}
// a delegated worker run (runs.jsonl parentRunId set: the station's team dispatch started it for a lead) that the HOST
// stopped: its slice of the lead's dispatch wall clock ran out, the lead was cancelled, or the liveness check saw it
// stall. The station records that as reason "cancelled" (outcome "stopped", failureCode "", often `cancelledWhile`),
// whichever of the three it was. It says nothing about the worker's provider, so it is no evidence for or against the
// worker's chain entry: left out of every judgement of it. A child that ended on a real provider error is not this and
// counts exactly as a top-level run does; a top-level run the owner or a routine cancelled keeps its old meaning.
const HOST_STOP_REASONS = ['cancelled', 'canceled', 'stopped', 'stalled', 'timeout'];
function hostStoppedChild(r) {
  if (!r || !r.parentRunId) return false;
  if (providerError(r)) return false;
  return HOST_STOP_REASONS.includes(String(r.reason || '')) || r.outcome === 'stopped' || !!r.cancelledWhile;
}

// one station call: (method, path, body) -> { status, body }; the token goes only in the header
function stationCall(root, host) {
  return (method, p, body, timeoutMs) => new Promise((resolve, reject) => {
    const token = mm.readSecret(root, 'station-token'); if (!token) return reject(new Error('no station token (secrets/station-token)'));
    const u = new URL((host || co.STATION_URL) + p);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, timeout: timeoutMs || 15000,
      headers: Object.assign({ 'x-starnet-token': token }, body ? { 'Content-Type': 'application/json' } : {}) }, res => {
      let d = ''; res.on('data', c => { d += c; if (d.length > 4e6) d = d.slice(-1e6); }); res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end();
  });
}
const parse = r => { try { return JSON.parse(r.body); } catch (_) { return null; } };

/* ASKS: what a governed model change says to the owner (lib/governance.js decide): plain words up front, the model
 * ids and the --approved reference in `technical`. Exported so a test files it at approve. */
const ASKS = {
  chain: ({ name, summary, approved, why }) => {
    const w = why && why !== true ? gov.plainPart(String(why).replace(/\s+/g, ' ').trim().replace(/[.!]$/, '').slice(0, 200)) : null;
    return { summary: 'change which AI ' + name + ' works with', recommendation: w ? 'yes: ' + w.replace(/^./, c => c.toLowerCase()) : 'yes',
      default: name + ' keeps the AI they use now', technical: summary + '. Approved: ' + String(approved || '') };
  },
};
function makeModels(o) {
  o = o || {};
  const root = path.resolve(o.root || co.ROOT);
  const P = k => path.join(root, REL[k]);
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const call = o.call || stationCall(root, o.host);
  const dry = !!o.dry;
  const sink = typeof o.log === 'function' ? o.log : null;
  const govOpts = Object.assign({ root }, o.gov || {});

  function note(line) {
    if (o.quiet) return;
    if (sink) { sink('MODELS ' + line); return; }
    const t = now(); console.error(stamp(t) + ' MODELS ' + line);
    if (dry) return;
    try { const f = P('dispatchLog'); fs.mkdirSync(path.dirname(f), { recursive: true }); if (!fs.existsSync(f)) fs.writeFileSync(f, '# Dispatch log\n\n'); fs.appendFileSync(f, '- ' + stamp(t) + ' MODELS ' + line + '\n'); } catch (_) {}
  }
  const policy = () => readJson(P('policy'), {}) || {};
  const crew = () => (readJson(P('loops'), {}) || {}).agents || {};
  const ownerName = () => String((((readJson(P('company'), {}) || {}).owner) || {}).name || 'Owner');
  const isOwner = by => { const b = String(by || '').trim().toLowerCase(); return !!b && (b === 'owner' || b === ownerName().trim().toLowerCase()); };
  const ceoId = () => { const c = crew(); const ids = Object.keys(c); return ids.find(id => co.holds(c[id], 'ceo')) || ids.find(id => c[id] && c[id].manager == null) || 'agent'; };
  const failover = () => Object.assign({}, FAILOVER, policy().failover || {});
  function seatChains(pol) {
    const out = {};
    for (const [id, s] of Object.entries((pol || policy()).seats || {})) {
      if (id.startsWith('_') || !s || !Array.isArray(s.chain)) continue;
      const chain = s.chain.map(parseEntry).filter(Boolean);
      if (chain.length) out[id] = Object.assign({}, s, { chain });
    }
    return out;
  }
  function allowedWhy(e, pol) {
    pol = pol || policy();
    const fam = (pol.allowed || {})[e.provider];
    // the free fallback: openrouter/free needs "free" on allowed.openrouter and freeFallback not off; a real free id it
    // resolved to (company/state/free-models.json) is allowed through it, a paid OpenRouter id only when listed itself
    if (FM.isAlias(e)) { if (!FM.aliasAllowed(pol)) return 'openrouter/free is off (company/model-policy.json allowed.openrouter.models has no "free", or freeFallback.enabled is false)'; }
    else if ((!fam || !Array.isArray(fam.models) || !fam.models.includes(e.model)) && !FM.allowedPair(pol, e.provider, e.model, root)) return keyOf(e) + ' is not on the allowed list (company/model-policy.json allowed)';
    if (e.effort && !EFFORTS.includes(e.effort)) return 'effort "' + e.effort + '" is not one of ' + EFFORTS.join(', ');
    return null;
  }
  const tierOf = (e, pol) => e.provider === 'claude-cli' ? ((((pol || policy()).allowed || {})['claude-cli'] || {}).tiers || {})[e.model] || null : null;
  function resolveSeat(x) {
    const c = crew(); const s = String(x || '').trim(); if (!s) return null;
    if (c[s]) return s;
    const low = s.toLowerCase();
    return Object.keys(c).find(id => String(c[id].name || '').toLowerCase() === low) || Object.keys(c).find(id => id.toLowerCase() === low) || null;
  }

  // where the seat's current pair sits in its chain: the exact entry, else openrouter/free when the pair is a free model
  function indexIn(chain, pick) {
    if (!pick) return -1;
    const k = keyOf(pick), i = chain.findIndex(e => keyOf(e) === k);
    return i >= 0 ? i : chain.findIndex(e => FM.isAlias(e) && pick.model !== FM.ALIAS && FM.isFreePair(pick.provider, pick.model, root));
  }

  /* ---- station reads ---- */
  async function providers() {
    try {
      const r = await call('GET', '/api/providers', null, 10000);
      const j = parse(r); if (r.status !== 200 || !j || !Array.isArray(j.providers)) return null;
      const out = {}; for (const p of j.providers) if (p && p.id) out[p.id] = { id: p.id, name: p.name || p.label || p.id, configured: p.configured === true, ready: p.unattendedReady !== false, reason: p.reason || null, unmetered: p.unmetered === true };
      return out;
    } catch (_) { return null; }
  }
  async function jobs() { const r = await call('GET', '/api/cron', null, 15000); const j = parse(r); if (r.status !== 200 || !j) throw new Error('GET /api/cron answered HTTP ' + r.status); return j.jobs || []; }
  const rosterRows = () => { const r = readJson(P('roster'), null); return (r && Array.isArray(r.agents)) ? r.agents : []; };
  const jobPair = j => ({ provider: (j.wire && j.wire.provider) || j.provider || '', model: (j.wire && j.wire.model) || j.model || '', effort: j.reasoningEffort || undefined });
  const seatJobs = (all, id) => (all || []).filter(j => j && j.agentId === id && j.noAgent !== true);
  function current(id, all) {
    const c = crew()[id] || {};
    const js = seatJobs(all, id);
    const loop = js.find(j => c.loop && (j.name === c.loop || String(j.name).startsWith(c.loop))) || js[0] || null;
    const row = rosterRows().find(r => r && r.agentId === id) || null;
    const pick = loop ? jobPair(loop) : row ? { provider: row.provider || '', model: row.model || '' } : null;
    return { pick: pick && pick.provider && pick.model ? pick : null, loop, jobs: js, roster: row ? { provider: row.provider || null, model: row.model || null, effort: row.reasoningEffort || null } : null,
      running: js.some(j => j.inFlight || j.state === 'running') };
  }
  // the seat's own runs from the station's run records (the newest last), the last 3 days
  function seatRuns(t) {
    // from the end of StarNet's runs.jsonl, the last 3 days only (lib/bounded.js; never the whole file)
    const out = {}; const since = t - 72 * HOUR;
    let rows = []; try { rows = require('./lib/bounded').jsonlWindow(P('runs'), { sinceMs: since, maxBytes: 32 << 20 }).rows; } catch (_) { return {}; }
    for (const r of rows) {
      const end = Number(r.endedAt || r.ts || r.startedAt) || 0; if (end < since || !r.agentId) continue;
      // a worker run its lead's dispatch stopped is not evidence about the provider (hostStoppedChild): left out here, the
      // one place evaluate()'s budget hold and provider-error streak read run outcomes from, so both treat it the same
      if (hostStoppedChild(r)) continue;
      (out[r.agentId] = out[r.agentId] || []).push({ provider: r.provider, model: r.model, reason: r.reason, failureCode: r.failureCode || '', error: String(r.error || '').slice(0, 160), at: end, parentRunId: r.parentRunId || undefined });
    }
    for (const k of Object.keys(out)) out[k].sort((a, b) => a.at - b.at);
    return out;
  }

  /* ---- can this entry run for this seat now? ---- */
  function evaluate(id, e, ctx) {
    const pol = ctx.pol, F = ctx.F, t = ctx.t, m = ctx.m;
    const bad = allowedWhy(e, pol); if (bad) return { ok: false, why: bad, hard: true };
    // openrouter/free: resolved NOW to one real free model (lib/free-models.js resolve: the company's key, a recent list,
    // the daily free limit, a model that just failed skipped for the next); that id is what the seat is set to
    let free = null;
    if (FM.isAlias(e)) {
      const sp = (pol.seats || {})[id] || {};
      free = FM.resolve({ root, policy: pol, now: t, runs: ctx.runs, cls: sp.class || null, hasKey: ctx.freeKey });
      if (!free.ok) return { ok: false, why: free.why, free: true };
    } else if (e.provider === FM.PROVIDER && FM.isFreePair(e.provider, e.model, root)) {
      // a real free id named directly (scoped routing lists them): the same daily limit and cooling resolve() applies to
      // the alias, so a direct pick stops at OpenRouter's daily cap instead of failing errorsInARow times per seat
      const until = FM.dailyLimitUntil(ctx.runs, t);
      if (until) return { ok: false, why: 'OpenRouter\'s daily free-model limit was reached today; open again at ' + new Date(until).toISOString().slice(0, 16) + ' UTC', free: true };
      const last = FM.coolingRun(ctx.runs, e.model, t, FM.settings(pol).coolMin);
      if (last) return { ok: false, why: 'free model ' + e.model + ' had a provider error ' + Math.round((t - FM.tOf(last)) / 60e3) + ' min ago (' + String(last.failureCode || last.error || 'error').slice(0, 80) + ')', free: true };
    }
    // a refusal block (the pacer's record, lib/refusal.js): this seat's run on this provider was refused and the block is
    // still on, so the entry cannot run for this seat until it ends; the seat runs on its next entry meanwhile
    const rb0 = ctx.refusalBlocks && ctx.refusalBlocks[id] && ctx.refusalBlocks[id][e.provider];
    // a seat summary with several refused models (byModel): show the block of the model this entry is
    const rb = rb0 && REF.blocksEntry(rb0, e) ? ((rb0.byModel && (Object.entries(rb0.byModel).find(([m]) => REF.sameModel(m, e.model)) || [])[1]) || rb0) : null;
    if (rb) return { ok: false, why: (NAMES[e.provider] || e.provider) + ' refused a run of "' + (rb.name || 'its routine') + '" ' + REF.whenText(Number(rb.at), co.TZ, t) + ' and is blocked for this seat until ' + REF.whenText(Number(rb.until), co.TZ, t), refusalBlock: true, connected: true };
    const pv = ctx.providers;
    if (pv) {
      const p = pv[e.provider];
      if (!p) return { ok: false, why: 'the provider "' + e.provider + '" is not on this station', hard: true, connected: false };
      if (!p.configured) {
        // a station that just started reports a provider it has not re-checked yet ("checking local sign-in"): that is a
        // wait, not a failover, for SETTLE_MIN after it was first seen so (then it counts as not connected, as before)
        if (SETTLING_RE.test(String(p.reason || ''))) {
          const k = e.provider, since = ctx.settling && ctx.settling[k];
          if (ctx.settling && !since) ctx.settling[k] = t;
          if (!since || t - since < SETTLE_MIN * MIN) return { ok: false, settling: true, why: (NAMES[e.provider] || p.name) + ' is still starting on the station (' + p.reason + '): waiting, not moving', connected: false };
        }
        return { ok: false, why: (NAMES[e.provider] || p.name) + ' is not connected on the station (' + (p.reason || 'no key or sign-in') + ')', hard: true, connected: false };
      }
      if (ctx.settling) delete ctx.settling[e.provider];
    }
    const connected = pv ? true : null;
    const metered = !free && !FM.isFreePair(e.provider, e.model, root) && !SUBS.includes(e.provider) && !(pv && pv[e.provider] && pv[e.provider].unmetered);   // a free model (the alias or a listed free id) costs nothing
    if (m) {
      if (e.provider === 'claude-cli' && m.claude && !m.claude.open) {
        const reserve = ctx.reserve && m.claude.known && !m.claude.hard && typeof m.claude.usedPct === 'number' && m.claude.usedPct < (m.claude.weekCap || 95);
        if (!reserve) return { ok: false, why: 'the pacer has Claude closed to routines: ' + m.claude.why, connected };
      }
      if (e.provider === 'custom' && m.minimax && !m.minimax.open) return { ok: false, why: 'the pacer has MiniMax closed: ' + m.minimax.why, connected };
      if (e.provider === 'deepseek' && m.deepseek && !m.deepseek.open) return { ok: false, why: 'DeepSeek is closed: ' + m.deepseek.why, connected };
      if (metered && m.rail && m.rail.pressure) return { ok: false, why: 'metered: the station\'s daily spend rail is at ' + Math.round(m.rail.pct) + '% (holds from ' + m.rail.holdAtPct + '%)', connected };
    }
    // the free entry's own holds were resolve()'s (per real model id): it can run on the model it resolved to
    if (free) return { ok: true, why: 'can run: ' + free.why, connected, resolved: Object.assign({ provider: e.provider, model: free.model }, e.effort ? { effort: e.effort } : {}), alternates: free.alternates || [] };
    // hostStoppedChild() again here, so a caller that hands evaluate() raw run rows gets the same rule as seatRuns()
    const mine = (ctx.runs[id] || []).filter(r => r.provider === e.provider && (!r.model || r.model === e.model) && !hostStoppedChild(r));
    const last = mine[mine.length - 1];
    if (last && last.reason === 'budget' && t - last.at < F.errorHoldMin * MIN) return { ok: false, why: 'a budget cap held this seat\'s run at ' + hm(last.at) + ' (retried after ' + F.errorHoldMin + ' min)', connected };
    let n = 0; for (let i = mine.length - 1; i >= 0 && providerError(mine[i]); i--) n++;
    if (n >= F.errorsInARow && last && t - last.at < F.errorHoldMin * MIN) return { ok: false, why: n + ' provider errors in a row on this seat (the last at ' + hm(last.at) + ': ' + (last.failureCode || last.error || 'error') + ')', connected };
    return { ok: true, why: 'can run' + (e.provider === 'claude-cli' && m && m.claude && !m.claude.open ? ' (claudeReserve: past the daily line, under the weekly stop)' : ''), connected };
  }

  function loadState() { return Object.assign({ v: 1, seats: {} }, readJson(P('state'), {}) || {}); }
  function saveState(st) { if (!dry) writeJson(P('state'), st); }
  function logMove(row) {
    if (dry) return;
    try { fs.mkdirSync(path.dirname(P('moves')), { recursive: true }); fs.appendFileSync(P('moves'), JSON.stringify(row) + '\n'); } catch (_) {}
  }
  function moves(id, n) {
    let txt = ''; try { txt = fs.readFileSync(P('moves'), 'utf8'); } catch (_) { return []; }
    const out = []; for (const l of txt.split('\n')) { if (!l) continue; try { const r = JSON.parse(l); if (!id || r.seat === id) out.push(r); } catch (_) {} }
    return out.slice(-(n || 50));
  }

  /* ---- apply an entry to a seat: roster model and every routine of that seat; idempotent ---- */
  async function applyEntry(id, e, all, cur) {
    const out = { roster: 'kept', routines: [], errors: [] };
    const row = cur && cur.roster;
    const rosterSame = row && row.provider === e.provider && row.model === e.model && (!e.effort || row.effort === e.effort);
    if (!rosterSame) {
      const r = await call('POST', '/api/agent/model', Object.assign({ agentId: id, model: e.model, provider: e.provider }, e.effort ? { effort: e.effort, reasoningEffort: e.effort } : {}));
      const j = parse(r) || {};
      if (r.status === 200 && j.ok !== false) out.roster = 'set' + (j.via ? ' via ' + j.via : '');
      else { out.roster = 'refused'; out.errors.push('POST /api/agent/model: HTTP ' + r.status + ' ' + String(r.body || '').slice(0, 160)); }
    }
    for (const j of seatJobs(all, id)) {
      const p = jobPair(j);
      if (p.provider === e.provider && p.model === e.model && (!e.effort || j.reasoningEffort === e.effort)) { out.routines.push({ id: j.id, name: j.name, kept: true }); continue; }
      const r = await call('POST', '/api/cron/update', { id: j.id, patch: Object.assign({ model: e.model, provider: e.provider }, e.effort ? { reasoningEffort: e.effort } : {}) });
      const v = require('./lib/station').cronResult(r, 'POST /api/cron/update ' + j.name), ok = v.ok;   // a 200 can be a decline
      out.routines.push({ id: j.id, name: j.name, set: ok });
      if (ok) { j.provider = e.provider; j.model = e.model; if (j.wire) { j.wire.provider = e.provider; j.wire.model = e.model; } if (e.effort) j.reasoningEffort = e.effort; }
      else out.errors.push(v.status === 200 ? v.reason : 'POST /api/cron/update ' + j.name + ': HTTP ' + r.status + ' ' + String(r.body || '').slice(0, 160));
    }
    out.ok = !out.errors.length;
    return out;
  }

  // the seat's manager hears about it when the seat had to fall to the last entry (the CEO seat: the owner, once)
  function tellManager(id, from, to, why, chain) {
    const c = crew(), seat = c[id] || {}, name = seat.name || id;
    const text = name + ' fell to the last model in their chain (' + label(to) + ', from ' + label(from) + '): ' + why + '. Every entry above it cannot run: ' + chain.slice(0, -1).map(x => keyOf(x.e) + ' — ' + x.why).join('; ') + '.';
    if (dry) return 'dry';
    const mgr = seat.manager && c[seat.manager];
    if (mgr) {
      const inbox = mgr.inbox || 'to-' + String(seat.manager).toLowerCase().replace(/[^a-z0-9]+/g, '-') + '.md';
      const f = path.join(P('handoffs'), inbox); fs.mkdirSync(path.dirname(f), { recursive: true });
      if (!fs.existsSync(f)) fs.writeFileSync(f, '# Handoffs\n');
      const day = stamp(now()).slice(0, 10);
      require('./lib/tool-blocks').append(f, '\n## ' + day + ' from models.js — ' + name + ' is on the last model in their chain\n**Need:** ' + text + ' Check the providers above (connected on the station, subscription open, credit), or change the chain with `node company/tools/models.js chain ' + id + ' ...`. The seat moves back up by itself once its primary can run again.\n**Why:** one more failure leaves ' + name + ' with nothing to run on (StarNet\'s station-wide fallback chain is the only backstop left).\n**Deadline:** ' + day + '\n**Status:** OPEN\n**Evidence:** company/state/model-moves.jsonl; `node company/tools/models.js show --seat ' + id + '`\n');
      return 'handoff to ' + (mgr.name || seat.manager);
    }
    try { gov.notify(fallbackNotice(name), Object.assign({}, govOpts, { technical: text + ' It moves back up by itself once its primary can run again.' })); } catch (_) {}
    return 'owner notified';
  }

  function sprintMechanical(id) { const f = readJson(P('sprintEffort'), null); return !!(f && f.sprint === true && f.seats && f.seats[id] === 'mechanical'); }

  /* ---- failover: one pass over every seat with a chain ---- */
  async function tick(a) {
    a = a || {};
    const pol = policy(), seats = seatChains(pol), ids = Object.keys(seats).filter(id => crew()[id]);
    if (!ids.length) return { ok: true, seats: 0, moves: [] };
    const F = Object.assign({}, FAILOVER, pol.failover || {}), t = now();
    const shadow = F.mode === 'shadow';
    const pv = await providers();
    let all = a.jobs; if (!Array.isArray(all)) all = await jobs();
    const st = loadState(), runs = seatRuns(t), out = [];
    for (const id of ids) {
      const s = seats[id], chain = s.chain, ss = st.seats[id] = st.seats[id] || { okSince: {} };
      ss.okSince = ss.okSince || {};
      st.settling = st.settling || {};
      const ctx = { pol, F, t, m: a.m || null, providers: pv, runs, settling: st.settling, refusalBlocks: { [id]: REF.blockedForSeat(seatJobs(all, id).map(j => j.id), { root, now: t, blocks: a.blocks }) }, reserve: s.claudeReserve === true || (s.claudeReserve !== false && id === ceoId()) };
      const ev = chain.map(e => ({ e, ...evaluate(id, e, ctx) }));
      // Sprint (cadence.js; dispatch.js writes sprint-effort.json): a seat whose open items are all Effort: mechanical
      // runs on the first entry of its OWN chain that is not Claude and can run, so the Claude quota stays for reasoning
      // work. Only inside the chain, only to an entry that can run now; a soft hold, so Claude is back as soon as a
      // reasoning item arrives (its okSince is kept, no recovery wait).
      // no flapping: after a move back up to Claude, the seat stays there at least 15 min before the next soft move down
      const softRest = ss.sprintUpAt && t - ss.sprintUpAt < 15 * MIN;
      if (!softRest && sprintMechanical(id) && ev.some(x => x.ok && x.e.provider !== 'claude-cli'))
        for (const x of ev) if (x.ok && x.e.provider === 'claude-cli') Object.assign(x, { ok: false, soft: true, why: 'Sprint: every open item is Effort: mechanical, so Claude is kept for reasoning work' });
      for (const x of ev) { const k = keyOf(x.e); if (x.ok || x.soft) { if (!ss.okSince[k]) ss.okSince[k] = t; } else delete ss.okSince[k]; }
      const cur = current(id, all), curKey = cur.pick ? keyOf(cur.pick) : null;
      const curIdx = indexIn(chain, cur.pick);
      if (curIdx >= 0 && ev[curIdx].settling) { out.push({ seat: id, action: 'wait', why: ev[curIdx].why }); continue; }
      const target = ev.findIndex(x => x.ok);
      const name = (crew()[id] || {}).name || id;
      if (target < 0) {
        const k = ev.map(x => x.why).join('|');
        if (ss.nothingKey !== k) { ss.nothingKey = k; note('NOTHING CAN RUN for ' + name + ': ' + ev.map(x => keyOf(x.e) + ' — ' + x.why).join('; ') + '; it stays on ' + (curKey || 'its current model') + ' (StarNet\'s station-wide fallback chain is the backstop)'); }
        out.push({ seat: id, action: 'stay', why: 'nothing in the chain can run' }); continue;
      }
      ss.nothingKey = '';
      // the chain entry (toE) and what the seat is set to (to): the same, except openrouter/free, set to the model it resolved to
      const toE = chain[target], to = ev[target].resolved ? Object.assign({}, toE, ev[target].resolved) : toE;
      let dir = null, why = '';
      if (curIdx === target) {
        // in place: keep the roster and every routine on it (an edit elsewhere drifted one of them)
        const drift = (cur.roster && (cur.roster.provider !== to.provider || cur.roster.model !== to.model)) || cur.jobs.some(j => keyOf(jobPair(j)) !== keyOf(to));
        if (drift) { dir = 'sync'; why = 'the roster or a routine was not on ' + keyOf(to); }
      } else if (curIdx < 0) { dir = 'down'; why = (curKey ? curKey + ' is not in the chain' : 'no model on record') + '; ' + keyOf(to) + ' is entry ' + (target + 1) + ' and ' + ev[target].why; }
      else if (!ev[curIdx].ok) { dir = target > curIdx ? 'down' : 'up'; why = keyOf(chain[curIdx]) + ' cannot run (' + ev[curIdx].why + ')'; }
      else if (target < curIdx) {
        const since = ss.okSince[keyOf(toE)], last = ss.lastMoveAt;
        if (ss.sprintSoft) { dir = 'up'; why = 'Sprint: reasoning work again, back to ' + keyOf(to); }   // the soft hold ended: no recovery wait
        else if (ss.ownerCleared && ss.ownerCleared.providers && ss.ownerCleared.providers.includes(to.provider)) { dir = 'up'; why = 'the owner cleared the refusal block (' + (ss.ownerCleared.why || 'no note') + '), so ' + keyOf(to) + ' runs again now'; delete ss.ownerCleared; }   // no recovery wait: the owner decided
        else if (t - since < F.recoverAfterMin * MIN) { out.push({ seat: id, action: 'wait', why: keyOf(to) + ' can run again since ' + hm(since) + '; back after ' + F.recoverAfterMin + ' min' }); continue; }
        else if (last && t - last < F.upAtMostEveryMin * MIN) { out.push({ seat: id, action: 'wait', why: 'moved at ' + hm(last) + '; at most one move back up every ' + F.upAtMostEveryMin + ' min' }); continue; }
        else dir = 'up', why = keyOf(to) + ' has been able to run since ' + hm(since) + (target === 0 ? ' (the primary)' : '');
      }
      if (!dir) { out.push({ seat: id, action: 'stay', index: target }); continue; }
      if (cur.running && (dir !== 'sync' || ev[target].resolved)) { out.push({ seat: id, action: 'wait', why: 'a run is in progress; moved after it ends' }); continue; }
      if (shadow || dry) {
        const k = dir + '>' + keyOf(to);
        if (ss.shadowKey !== k) { ss.shadowKey = k; note((shadow ? 'SHADOW' : 'DRY') + ' would move ' + name + ' ' + (curKey || '?') + ' -> ' + label(to) + ': ' + why); }
        out.push({ seat: id, action: 'would-' + dir, to, why }); continue;
      }
      if (ss.failedAt && t - ss.failedAt < 10 * MIN && ss.failedKey === keyOf(to)) { out.push({ seat: id, action: 'wait', why: 'the last attempt to apply ' + keyOf(to) + ' failed at ' + hm(ss.failedAt) }); continue; }
      const res = await applyEntry(id, to, all, cur);
      const row = { at: new Date(t).toISOString(), seat: id, name, from: curKey, to: keyOf(to), effort: to.effort || null, toIndex: target, of: chain.length, direction: dir, why, applied: res.ok, roster: res.roster, routines: res.routines.length, errors: res.errors };
      if (!res.ok) { ss.failedAt = t; ss.failedKey = keyOf(to); note('MOVE FAILED ' + name + ' -> ' + label(to) + ': ' + res.errors.join('; ')); logMove(row); out.push(Object.assign({ action: 'failed' }, row)); continue; }
      ss.failedAt = null; ss.shadowKey = '';
      if (ev[target].resolved && to.provider === FM.PROVIDER) FM.writePick(root, { model: to.model, alternates: ev[target].alternates }, t);   // the station's in-request alternates
      if (dir !== 'sync') { ss.lastMoveAt = t; ss.lastWhy = why; ss.index = target; if (/^Sprint: reasoning work again/.test(why)) ss.sprintUpAt = t; ss.sprintSoft = ev.some(x => x.soft) && dir === 'down' ? true : undefined; }
      note((dir === 'sync' ? 'SYNC ' : 'MOVE ') + name + ' ' + (curKey || '?') + ' -> ' + label(to) + ' (entry ' + (target + 1) + ' of ' + chain.length + '): ' + why);
      if (dir === 'down' && target === chain.length - 1 && chain.length > 1) row.told = tellManager(id, cur.pick, to, why, ev);
      logMove(row);
      out.push(Object.assign({ action: dir }, row));
    }
    saveState(st);
    return { ok: true, seats: ids.length, moves: out.filter(x => ['down', 'up', 'sync', 'failed'].includes(x.action)), all: out };
  }

  /* ---- show: every seat, its chain and what it runs now ---- */
  async function show(a) {
    a = a || {};
    const pol = policy(), seats = seatChains(pol), c = crew(), F = Object.assign({}, FAILOVER, pol.failover || {}), t = now();
    const pv = await providers();
    let all = []; let stationUp = true; try { all = Array.isArray(a.jobs) ? a.jobs : await jobs(); } catch (_) { stationUp = false; }
    let m = a.m || null;
    if (!m && stationUp && !a.noPacer) {
      try { const PZ = require('./pacer.js').makePacer({ root, readOnly: true, quiet: true }); const pst = PZ.loadState(); m = await PZ.measure(pst, all, { fetch: false }); } catch (_) { m = null; }
    }
    const st = loadState(), runs = seatRuns(t);
    const ids = a.seat ? [a.seat] : Object.keys(c);
    const rows = ids.map(id => {
      const s = seats[id] || null, cur = current(id, all), curKey = cur.pick ? keyOf(cur.pick) : null;
      const ctx = { pol, F, t, m, providers: pv, runs, refusalBlocks: { [id]: REF.blockedForSeat(seatJobs(all, id).map(j => j.id), { root, now: t }) }, reserve: !!s && (s.claudeReserve === true || (s.claudeReserve !== false && id === ceoId())) };
      const chain = (s ? s.chain : []).map((e, i) => Object.assign({ index: i, key: keyOf(e), tier: tierOf(e, pol) }, e, evaluate(id, e, ctx)));
      const idx = indexIn(chain, cur.pick);
      const ss = st.seats[id] || {};
      const last = moves(id, 1)[0] || null;
      let why;
      if (!s) why = 'no chain of its own: ' + (curKey ? 'on ' + curKey + (pol.routing && pol.routing.routines ? ', where the pacer\'s routing table or the last hand change put it' : '') : 'no model on record');
      else if (idx === 0) why = 'the primary' + (chain[0].ok ? ', and it can run' : '; it cannot run (' + chain[0].why + ') and the next tick moves it');
      else if (idx > 0) why = 'fallback ' + idx + ' of ' + (chain.length - 1) + ': ' + (ss.lastWhy || (last && last.why) || 'moved here earlier') + (chain.slice(0, idx).some(x => x.ok) ? '; it moves back up once that has held for ' + F.recoverAfterMin + ' min' : '');
      else why = curKey ? curKey + ' is not in its chain; the next tick moves it to the first entry that can run' : 'no model on record';
      return { id, name: (c[id] || {}).name || id, title: (c[id] || {}).title || '', manager: (c[id] || {}).manager || null, hasChain: !!s,
        primary: chain[0] || null, chain, now: { model: cur.pick, index: idx, why, roster: cur.roster, routines: cur.jobs.map(j => Object.assign({ id: j.id, name: j.name }, jobPair(j))), running: cur.running },
        claudeReserve: ctx.reserve, setBy: s && s.setBy || null, setAt: s && s.setAt || null, history: moves(id, a.seat ? 50 : 10).reverse(),
        // a refused run retried on the next model (lib/refusal.js) in the last 24 h: Settings › Models says so
        lastRefusal: ss.lastRefusal && t - Date.parse(ss.lastRefusal.at) < 24 * HOUR ? ss.lastRefusal : null,
        // active refusal blocks, each with the owner's plain line (Settings › Models and Crew › Model show it with Clear)
        refusalBlocks: Object.values(ctx.refusalBlocks[id] || {}).map(b => ({ provider: b.provider, routine: b.name || null, routineId: b.routineId, at: new Date(Number(b.at)).toISOString(), until: new Date(Number(b.until)).toISOString(),
          line: REF.blockLine((c[id] || {}).name || id, b, REF.refusalCount(cur.jobs.map(j => j.id), { root, now: t }), t) })) };
    });
    return { ok: true, at: new Date(t).toISOString(), station: stationUp ? 'up' : 'down', failover: F, providersKnown: !!pv,
      providers: pv ? Object.values(pv).filter(p => (pol.allowed || {})[p.id]).map(p => ({ id: p.id, name: p.name, connected: p.configured, reason: p.reason })) : [],
      pacer: m ? { claude: m.claude && { open: m.claude.open, why: m.claude.why }, minimax: m.minimax && { open: m.minimax.open, why: m.minimax.why }, deepseek: m.deepseek && { open: m.deepseek.open, why: m.deepseek.why }, rail: m.rail && { pct: m.rail.pct, pressure: m.rail.pressure } } : null,
      backstop: 'StarNet\'s station-wide fallback chain (GET /api/fallback/chain) still catches a single run whose model fails mid-run; this tool never changes it.',
      seats: rows };
  }

  /* ---- runnableNow: for every crew seat, which of its candidate entries can run NOW ----
     The station's one-run override allowlist (lib/override-allow.js, StarNet patch 0017) is built from this: the SAME
     evaluate() the failover tick uses (allowed list, connected, pacer gates incl. the owner's subscription stops, quota
     closures, the metered rail, refusal blocks, budget and provider-error holds). entriesFor(id, seat) names a seat's
     candidates (default: its chain). Fail closed: without a pacer measurement nothing is open (evaluate() would skip the
     subscription gates), and settling providers count as closed (a copy of the settling state, never saved). */
  async function runnableNow(a) {
    a = a || {};
    const pol = policy(), seats = seatChains(pol), c = crew(), F = Object.assign({}, FAILOVER, pol.failover || {}), t = now();
    const pv = a.providers !== undefined ? a.providers : await providers();
    let all = a.jobs; if (!Array.isArray(all)) all = await jobs();
    let m = a.m || null;
    if (!m) { try { const PZ = require('./pacer.js').makePacer({ root, readOnly: true, quiet: true }); const pst = PZ.loadState(); m = await PZ.measure(pst, all, { fetch: false }); } catch (_) { m = null; } }
    const ids = Object.keys(c);
    if (!m || !m.claude || !m.minimax) return { ok: false, why: 'no pacer measurement: nothing is open', seats: Object.fromEntries(ids.map(id => [id, []])) };
    const runs = seatRuns(t), settling = Object.assign({}, loadState().settling || {});
    const out = {};
    for (const id of ids) {
      const s = seats[id] || null;
      const cand = (typeof a.entriesFor === 'function' ? a.entriesFor(id, s) : (s ? s.chain : [])) || [];
      const ctx = { pol, F, t, m, providers: pv, runs, settling: Object.assign({}, settling), refusalBlocks: { [id]: REF.blockedForSeat(seatJobs(all, id).map(j => j.id), { root, now: t, blocks: a.blocks }) }, reserve: !!s && (s.claudeReserve === true || (s.claudeReserve !== false && id === ceoId())) };
      const open = [];
      for (const x of cand) {
        const e = parseEntry(x); if (!e || open.some(o2 => keyOf(o2) === keyOf(e))) continue;
        const r = evaluate(id, e, ctx); if (!r.ok) continue;
        const p = r.resolved || e;   // openrouter/free: the real model it resolved to
        if (!open.some(o2 => keyOf(o2) === keyOf(p))) open.push({ provider: p.provider, model: p.model });
      }
      out[id] = open;
    }
    return { ok: true, at: t, seats: out };
  }

  /* ---- check: every chain entry allowed, connected, and a routine-safe tier ---- */
  async function check() {
    const pol = policy(), seats = seatChains(pol), c = crew(), pv = await providers(), problems = [], notes = [];
    for (const [id, s] of Object.entries(seats)) {
      if (!c[id]) problems.push({ seat: id, why: 'seat "' + id + '" has a chain but is not on the crew (company/tools/loops.json)' });
      const seen = new Set();
      s.chain.forEach((e, i) => {
        const where = (c[id] && c[id].name || id) + ' entry ' + (i + 1) + ' (' + keyOf(e) + ')';
        if (seen.has(keyOf(e))) problems.push({ seat: id, entry: keyOf(e), why: where + ' is listed twice' }); seen.add(keyOf(e));
        const bad = allowedWhy(e, pol); if (bad) problems.push({ seat: id, entry: keyOf(e), why: where + ': ' + bad });
        // the free fallback is a last resort that may be unavailable (no key yet, no list yet): a note, never a problem
        if (FM.isAlias(e)) { if (!bad) { const r = FM.resolve({ root, policy: pol, now: now(), runs: [] }); notes.push({ seat: id, entry: keyOf(e), why: where + ': ' + (r.ok ? 'resolves to ' + r.model : r.why) }); } return; }
        if (!pv) { if (i === 0) notes.push({ seat: id, why: 'the station did not answer GET /api/providers: connections not checked' }); }
        else if (!pv[e.provider]) problems.push({ seat: id, entry: keyOf(e), why: where + ': the provider is not on this station' });
        else if (!pv[e.provider].configured) problems.push({ seat: id, entry: keyOf(e), why: where + ': ' + (NAMES[e.provider] || e.provider) + ' is not connected (' + (pv[e.provider].reason || 'no key or sign-in') + ')' });
        const tier = tierOf(e, pol); if (tier === 'heavy' || tier === 'top') notes.push({ seat: id, entry: keyOf(e), why: where + ' is a ' + tier + ' Claude tier: the model policy keeps routines on Haiku or Sonnet' });
      });
      if (s.chain.length > MAX_CHAIN) problems.push({ seat: id, why: 'the chain has ' + s.chain.length + ' entries (at most ' + MAX_CHAIN + ')' });
    }
    return { ok: !problems.length, seats: Object.keys(seats).length, problems, notes };
  }

  /* ---- set / chain: the governed change ---- */
  function deciders(id) {
    const c = crew(), seat = c[id] || {}, people = Object.keys(c).find(x => co.holds(c[x], 'people')) || ceoId();
    const names = [seat.manager && c[seat.manager] && c[seat.manager].name, c[people] && c[people].name].filter(Boolean);
    return [...new Set(names)];
  }
  function approverOk(text, allowed) {
    const tx = String(text || '').trim().toLowerCase();
    return allowed.some(n => { const full = String(n).trim().toLowerCase(), first = full.split(/\s+/)[0]; const sw = w => w && tx.startsWith(w) && (tx.length === w.length || /[^a-z0-9]/.test(tx.charAt(w.length))); return sw(full) || sw(first); });
  }
  async function change(id, chain, a, what) {
    const by = String(a.by || '').trim(); if (!by || a.by === true) return { code: 2, ok: false, error: '--by <name> is required' };
    const c = crew(); if (!c[id]) return { code: 2, ok: false, error: 'no seat "' + a.seat + '" on the crew (company/tools/loops.json)' };
    if (!chain.length) return { code: 2, ok: false, error: 'the chain needs at least one entry (the primary)' };
    if (chain.some(e => !e)) return { code: 2, ok: false, error: 'chain entries are provider/model, e.g. deepseek/deepseek-flash or claude-cli/claude-sonnet-5-5@high' };
    if (chain.length > MAX_CHAIN) return { code: 2, ok: false, error: 'at most ' + MAX_CHAIN + ' entries' };
    if (new Set(chain.map(keyOf)).size !== chain.length) return { code: 2, ok: false, error: 'an entry is listed twice' };
    const pol = policy();
    for (const e of chain) { const bad = allowedWhy(e, pol); if (bad) return { code: 2, ok: false, error: bad }; }
    const owner = isOwner(by), name = c[id].name || id;
    const summary = (what || 'set the model chain') + ' for ' + name + ': ' + chain.map(label).join(' > ');
    if (!owner) {
      if (id === ceoId()) return { code: 2, ok: false, error: 'the CEO\'s model is the owner\'s call' };
      const allowed = deciders(id);
      if (!approverOk(a.approved, allowed)) return { code: 2, ok: false, error: '--approved must start with who decided: ' + (allowed.join(' or ') || 'the seat\'s manager or the people holder') + ' (then where and when)' };
      const needCeo = (pol.needsCeoApproval || []).map(String), ceoN = String((c[ceoId()] || {}).name || '').toLowerCase();
      if (chain.some(e => needCeo.includes(e.model) || needCeo.includes(keyOf(e))) && !(ceoN && String(a.approved).toLowerCase().split(/[^a-z0-9]+/).includes(ceoN.split(/\s+/)[0])))
        return { code: 2, ok: false, error: 'a chain with ' + chain.filter(e => needCeo.includes(e.model)).map(keyOf).join(', ') + ' also needs the CEO (' + (c[ceoId()] || {}).name + ') named in --approved' };
      const d = gov.decide('models', Object.assign({ by, ref: 'models:chain:' + id + ':' + chain.map(label).join(',') }, ASKS.chain({ name, summary, approved: a.approved, why: a.why })), govOpts);
      if (!d.allowed) return { code: 3, ok: false, error: gov.refusal('models', d), governance: { category: 'models', level: d.level, questionId: d.questionId || null, denied: !!d.denied } };
    }
    const before = (seatChains(pol)[id] || {}).chain || null;
    const fresh = policy(); fresh.seats = fresh.seats || {};
    if (!fresh.seats._doc) fresh.seats = Object.assign({ _doc: 'Per-seat model chains (company/tools/models.js): seats.<station agent id>.chain is an ordered list of {provider, model, effort?}; the first entry is the primary, the rest are fallbacks the seat moves down to when one cannot run, and back up when it recovers. The pacer leaves these seats\' routines alone. Change it with models.js set/chain (or the console Crew > seat > Model panel).' }, fresh.seats);
    fresh.seats[id] = Object.assign({}, fresh.seats[id] || {}, { chain: chain.map(e => Object.assign({ provider: e.provider, model: e.model }, e.effort ? { effort: e.effort } : {})), setBy: by, setAt: new Date(now()).toISOString() });
    if (!dry) writeJson(P('policy'), fresh);
    try { if (!dry) { const f = P('staffLog'); fs.mkdirSync(path.dirname(f), { recursive: true }); if (!fs.existsSync(f)) fs.writeFileSync(f, '# Staff log\n\nHires, model changes and departures.\n\n'); fs.appendFileSync(f, '- ' + stamp(now()) + ' MODEL CHAIN ' + name + ' (' + id + '): ' + (before ? before.map(label).join(' > ') : 'none') + ' -> ' + chain.map(label).join(' > ') + ' by ' + by + (owner ? ' (owner)' : ' (approved: ' + a.approved + ')') + '\n'); } } catch (_) {}
    // apply: a new primary runs at once; a chain edit moves the seat only when its current model left the chain
    let applied = null;
    try {
      const all = await jobs(); const cur = current(id, all); const curKey = cur.pick ? keyOf(cur.pick) : null;
      const primaryChanged = !before || keyOf(before[0]) !== keyOf(chain[0]) || (before[0].effort || '') !== (chain[0].effort || '');
      const inChain = curKey && chain.some(e => keyOf(e) === curKey);
      if (primaryChanged || !inChain) {
        const to = chain[0];
        applied = dry ? { ok: true, dry: true } : await applyEntry(id, to, all, cur);
        if (!dry) {
          const st = loadState(); st.seats[id] = { okSince: {}, lastMoveAt: now(), lastWhy: 'set by ' + by, index: 0 }; saveState(st);
          logMove({ at: new Date(now()).toISOString(), seat: id, name, from: curKey, to: keyOf(to), effort: to.effort || null, toIndex: 0, of: chain.length, direction: 'set', why: (what || 'chain set') + ' by ' + by, applied: applied.ok, roster: applied.roster, routines: (applied.routines || []).length, errors: applied.errors || [] });
          note('SET ' + name + ' -> ' + label(to) + ' by ' + by + ' (chain ' + chain.map(keyOf).join(' > ') + ')' + (applied.ok ? '' : '; NOT applied: ' + applied.errors.join('; ')));
        }
      } else applied = { ok: true, kept: curKey };
    } catch (e) { applied = { ok: false, errors: ['the station did not answer: ' + e.message + ' (the chain is saved; the next dispatcher tick applies it)'] }; }
    return { code: applied && applied.ok === false ? 1 : 0, ok: !(applied && applied.ok === false), seat: id, name, chain: chain.map(label), before: before ? before.map(label) : null, by, owner, applied };
  }
  async function setPrimary(a) {
    const id = resolveSeat(a.seat); if (!id) return { code: 2, ok: false, error: 'no seat "' + (a.seat || '') + '" on the crew' };
    const e = parseEntry(a.primary); if (!e) return { code: 2, ok: false, error: '--primary provider/model is required' };
    if (a.effort && a.effort !== true) e.effort = String(a.effort);
    const pol = policy(), cur = (seatChains(pol)[id] || {}).chain;
    let rest = cur ? cur.filter(x => keyOf(x) !== keyOf(e)) : null;
    if (!rest) { try { const c0 = current(id, await jobs()).pick; rest = c0 && keyOf(c0) !== keyOf(e) && !allowedWhy(c0, pol) ? [{ provider: c0.provider, model: c0.model }] : []; } catch (_) { rest = []; } }
    return change(id, [e].concat(rest), a, 'set the primary model');
  }
  async function editChain(a) {
    const id = resolveSeat(a.seat); if (!id) return { code: 2, ok: false, error: 'no seat "' + (a.seat || '') + '" on the crew' };
    const pol = policy(); let chain = ((seatChains(pol)[id] || {}).chain || []).slice();
    if (a.set && a.set !== true) chain = parseList(a.set);
    else if (a.add && a.add !== true) {
      const e = parseEntry(a.add); if (!e) return { code: 2, ok: false, error: '--add provider/model' };
      if (!chain.length) { try { const c0 = current(id, await jobs()).pick; if (c0 && !allowedWhy(c0, pol)) chain.push({ provider: c0.provider, model: c0.model }); } catch (_) {} }
      chain = chain.filter(x => keyOf(x) !== keyOf(e));
      const at = a.at != null && a.at !== true ? Math.max(1, Math.min(chain.length + 1, Number(a.at) || chain.length + 1)) : chain.length + 1;
      chain.splice(at - 1, 0, e);
    } else if (a.remove && a.remove !== true) {
      const e = parseEntry(a.remove); if (!e) return { code: 2, ok: false, error: '--remove provider/model' };
      if (!chain.some(x => keyOf(x) === keyOf(e))) return { code: 2, ok: false, error: keyOf(e) + ' is not in the chain' };
      chain = chain.filter(x => keyOf(x) !== keyOf(e));
    } else return { code: 2, ok: false, error: 'chain <seat> --set "p/m,p/m" | --add p/m [--at N] | --remove p/m' };
    return change(id, chain, a, 'set the model chain');
  }

  /* ---- routable: the owner's switch for whether scoped routing may pick a model by itself (docs/ROUTING.md) ----
     company/model-policy.json routable: { "<provider/model>" or "<provider/prefix>*": true|false, _set: { key: {by, at, why} } }.
     Only the router reads it: models.js set/chain and hire.js still assign any allowed model on purpose. Owner only
     (lib/owner.js refusal: the owner's own shell or the console). */
  function routableList() { return require('./lib/capability').routableList(policy(), { root }); }
  function setRoutable(a) {
    const C = require('./lib/capability');
    const key = String(a.pair || '').trim(), v = String(a.value || '').trim().toLowerCase();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:\[\]\/-]*\*?$/.test(key)) return { code: 2, ok: false, error: 'routable <provider/model> on|off: the model is provider/model, or provider/prefix* for every model that starts so' };
    if (!['on', 'off'].includes(v)) return { code: 2, ok: false, error: 'routable <provider/model> on|off' };
    const by = String(a.by || '').trim();
    if (!isOwner(by)) return { code: 2, ok: false, error: 'whether a model may be picked automatically is the owner\'s decision: --by owner from the owner\'s own shell, or the console (Settings › Models › Automatic picks)' };
    const ref = require('./lib/owner').refusal(by, 'the routable switch'); if (ref) return { code: 2, ok: false, error: ref };
    const want = v === 'on';
    const pol = policy();
    const before = C.routable({ provider: key.split('/')[0], model: key.slice(key.indexOf('/') + 1).replace(/\*$/, '') }, pol);
    const map = Object.assign({}, (pol.routable && typeof pol.routable === 'object') ? pol.routable : {});
    if (map[key] === want) return { code: 0, ok: true, changed: false, pair: key, routable: want, summary: key + ' is ' + (want ? 'on' : 'off') + ' already' };
    const at = new Date(now()).toISOString(), why = a.why && a.why !== true ? String(a.why).replace(/[\r\n]+/g, ' ').trim().slice(0, 300) : '';
    map[key] = want;
    map._set = Object.assign({}, map._set || {}, { [key]: Object.assign({ by: 'owner', at }, why ? { why } : {}) });
    if (!map._doc) map._doc = 'Which models scoped routing (docs/ROUTING.md) may pick by itself: "<provider/model>" or "<provider/prefix>*" -> true|false (the longest key wins; a model with no key is routable, except a needsCeoApproval model, which is off until the owner turns it on). Only the router reads it: a model can still be assigned on purpose (models.js set/chain, hire.js). Owner only: models.js routable <pair> on|off --by owner, or Settings › Models › Automatic picks.';
    const fresh = Object.assign({}, pol, { routable: Object.assign({ _doc: map._doc }, map) });
    if (!dry) writeJson(P('policy'), fresh);
    let decision = null;
    try { if (!dry) decision = require('./decision.js').add({ by: 'owner', text: 'Model routing: ' + key + (want ? ' may be picked automatically' : ' is not picked automatically') + ' (it can still be assigned on purpose).', why: why || undefined }); } catch (e) { decision = { error: e.message }; }
    note('ROUTABLE ' + key + ' ' + (before.ok ? 'on' : 'off') + ' -> ' + v + ' by owner' + (why ? ' (' + why + ')' : ''));
    return { code: 0, ok: true, changed: true, pair: key, routable: want, was: before.ok, by: 'owner', decision: decision && decision.ok ? decision.id : undefined };
  }

  return { root, policy, seatChains, resolveSeat, evaluate, runnableNow, tick, show, check, setPrimary, editChain, change, moves, providers, applyEntry, current, loadState, routableList, setRoutable };
}

/* The default chain for a new hire: [the interviewed model, candidateDefault, a subscription model if one is connected]
   (allowed models only, no duplicates). `providers` is GET /api/providers' list (or a map id -> {configured}). */
function hireChain(cand, providers, pol) {
  pol = pol || readJson(co.p(REL.policy), {}) || {};
  const conn = id => { if (!providers) return false; const list = Array.isArray(providers) ? providers : Object.values(providers); const p = list.find(x => x && x.id === id); return !!(p && p.configured); };
  const ok = e => { const f = (pol.allowed || {})[e.provider]; return !!(f && Array.isArray(f.models) && f.models.includes(e.model)); };
  const out = [];
  const add = e => { e = parseEntry(e); if (e && ok(e) && !out.some(x => keyOf(x) === keyOf(e))) out.push(e); };
  add(cand);
  const cd = pol.candidateDefault || {}; if (cd.provider && cd.model) add({ provider: cd.provider, model: cd.model, effort: cd.effort });
  const rm = (pol.routing && pol.routing.models) || {};
  const subs = [rm.sonnet, rm.haiku, rm.minimax].filter(Boolean).concat([{ provider: 'claude-cli', model: 'claude-sonnet-5-5' }]);
  if (!out.some(e => SUBS.includes(e.provider))) { const s = subs.find(e => e && SUBS.includes(e.provider) && conn(e.provider) && ok(e)); if (s) add(s); }
  const kimi = { provider: 'kimi-key', model: 'kimi-for-coding' };
  if (conn(kimi.provider) && ok(kimi)) add(kimi);
  // the free fallback last, behind every subscription and paid entry (docs/FREE-MODELS.md); only while the policy allows it
  if (out.length && FM.aliasAllowed(pol)) add({ provider: FM.PROVIDER, model: FM.ALIAS });
  return out;
}
/* hire.js: record the new hire's chain in model-policy.json (no station call: the hire already runs on entry 1). */
function recordHireChain(seatId, chain, by, root) {
  const f = path.join(root || co.ROOT, REL.policy);
  const pol = readJson(f, null); if (!pol || !chain || !chain.length) return false;
  pol.seats = pol.seats || {};
  if (pol.seats[seatId] && Array.isArray(pol.seats[seatId].chain) && pol.seats[seatId].chain.length) return false;   // never over a chain someone set
  pol.seats[seatId] = { chain: chain.map(e => Object.assign({ provider: e.provider, model: e.model }, e.effort ? { effort: e.effort } : {})), setBy: by || 'hire.js', setAt: new Date().toISOString(), why: 'hire default: interviewed model, candidateDefault, a connected subscription' };
  writeJson(f, pol);
  return true;
}
/* hire.js remodel: a seat that has a chain takes the new model as its primary (the rest stay behind it), so the next
   failover tick does not move it straight back. No-op for a seat without a chain. */
function putPrimary(seatId, entry, by, root) {
  const f = path.join(root || co.ROOT, REL.policy);
  const pol = readJson(f, null); const s = pol && pol.seats && pol.seats[seatId];
  if (!s || !Array.isArray(s.chain) || !s.chain.length) return false;
  const e = parseEntry(entry); if (!e) return false;
  s.chain = [Object.assign({ provider: e.provider, model: e.model }, e.effort ? { effort: e.effort } : {})].concat(s.chain.filter(x => !(x && x.provider === e.provider && x.model === e.model)));
  s.setBy = by || 'hire.js remodel'; s.setAt = new Date().toISOString();
  writeJson(f, pol);
  return true;
}
/* pacer.js: the station ids whose routines follow a seat chain (the pacer leaves them alone) */
function chainedSeats(root) {
  const pol = readJson(path.join(root || co.ROOT, REL.policy), {}) || {};
  return new Set(Object.entries(pol.seats || {}).filter(([k, s]) => !k.startsWith('_') && s && Array.isArray(s.chain) && s.chain.length).map(([k]) => k));
}
/* the dispatcher's tick (called from pacer.js hookLocked with its measurement): fail-safe, never throws */
async function tick(a) {
  a = a || {};
  try { return await makeModels({ root: a.root, call: a.call, now: a.now, log: a.log, dry: a.dry }).tick({ m: a.m, jobs: a.jobs, blocks: a.blocks }); }
  catch (e) { if (typeof a.log === 'function') a.log('MODELS ERROR: ' + String((e && e.message) || e).slice(0, 200)); return { ok: false, error: String(e && e.message || e) }; }
}

/* ---------- selftest: a temp company and a fake station ---------- */
async function selftest() {
  const os = require('os'); const assert = require('assert');
  const root = require('./lib/temp-life').tmpDir('models-selftest-');
  const w = (rel, d) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof d === 'string' ? d : JSON.stringify(d, null, 1)); };
  const pol = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'model-policy.json'), 'utf8'));
  pol.freeFallback = Object.assign({}, pol.freeFallback, { enabled: true });   // shipped off; on for these cases
  delete pol.seats;
  w(REL.policy, pol);
  w(REL.company, { name: 'Selftest Co', owner: { name: 'Pat Owner' } });
  w('secrets/station-token', 'x');
  w(REL.loops, { agents: { agent: { name: 'Alex', functions: ['ceo', 'people'], manager: null, loop: 'Founder loop', inbox: 'to-alex.md' },
    eng: { name: 'Jo', manager: 'agent', loop: 'Jo loop', inbox: 'to-jo.md' } } });
  w('company/state/governance.json', { categories: { models: 'approve' } });
  const S = { providers: { deepseek: true, 'claude-cli': true, custom: false, ollama: true }, calls: [],
    roster: { agent: { provider: 'deepseek', model: 'deepseek-flash' }, eng: { provider: 'claude-cli', model: 'claude-sonnet-5-5' } },
    jobs: [{ id: 'j1', name: 'Founder loop', agentId: 'agent', provider: 'deepseek', model: 'deepseek-flash' }, { id: 'j2', name: 'Jo loop', agentId: 'eng', provider: 'claude-cli', model: 'claude-sonnet-5-5' }] };
  const writeRoster = () => w(REL.roster, { agents: Object.entries(S.roster).map(([agentId, r]) => Object.assign({ agentId }, r)) });
  writeRoster();
  const call = async (method, p, body) => {
    S.calls.push({ method, p, body });
    if (p === '/api/providers') return { status: 200, body: JSON.stringify({ providers: Object.entries(S.providers).map(([id, c]) => ({ id, configured: c, unmetered: id === 'ollama', reason: c ? 'verified' : (S.reason && S.reason[id]) || 'credential missing' })) }) };
    if (p === '/api/cron') return { status: 200, body: JSON.stringify({ jobs: S.jobs }) };
    if (p === '/api/agent/model') { if (!S.providers[body.provider]) return { status: 409, body: '{"error":"not connected"}' }; S.roster[body.agentId] = { provider: body.provider, model: body.model, reasoningEffort: body.effort }; writeRoster(); return { status: 200, body: '{"ok":true,"via":"roster"}' }; }
    if (p === '/api/cron/update') { const j = S.jobs.find(x => x.id === body.id); Object.assign(j, body.patch); return { status: 200, body: JSON.stringify({ ok: true, job: j }) }; }
    return { status: 404, body: '{}' };
  };
  let T = Date.parse('2026-11-17T10:00:00Z');
  const logs = [];
  const M = () => makeModels({ root, call, now: () => T, log: l => logs.push(l) });
  const openM = { claude: { open: true, known: true, why: 'open' }, minimax: { open: true, why: 'open' }, deepseek: { open: true, why: 'open' }, rail: { pct: 10, pressure: false, holdAtPct: 85 } };
  const cases = []; const t = async (n, fn) => { try { await fn(); cases.push([n, true]); console.log('ok   ' + n); } catch (e) { cases.push([n, false]); console.log('FAIL ' + n + ': ' + e.message); } };
  try {
    await t('owner sets a chain directly; it applies the primary to roster and routine', async () => {
      const r = await M().editChain({ seat: 'Jo', set: 'deepseek/deepseek-flash@high,claude-cli/claude-sonnet-5-5,custom/MiniMax-M3.1-Flash', by: 'Pat Owner' });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.deepStrictEqual(readJson(path.join(root, REL.policy)).seats.eng.chain[0], { provider: 'deepseek', model: 'deepseek-flash', effort: 'high' });
      assert.strictEqual(S.roster.eng.provider, 'deepseek'); assert.strictEqual(S.jobs[1].provider, 'deepseek'); assert.strictEqual(S.jobs[1].reasoningEffort, 'high');
    });
    await t('applying again is idempotent (no station writes)', async () => {
      const n = S.calls.filter(c => c.method === 'POST').length;
      const r = await M().tick({ m: openM }); assert.strictEqual(r.moves.length, 0, JSON.stringify(r));
      assert.strictEqual(S.calls.filter(c => c.method === 'POST').length, n);
    });
    await t('an agent needs --approved and the models level: at approve it files an owner question (exit 3)', async () => {
      let r = await M().editChain({ seat: 'eng', add: 'claude-cli/haiku', by: 'Jo' }); assert.strictEqual(r.code, 2, JSON.stringify(r));
      r = await M().editChain({ seat: 'eng', add: 'claude-cli/haiku', by: 'Jo', approved: 'Alex, decisions.md' }); assert.strictEqual(r.code, 3, JSON.stringify(r)); assert.ok(r.governance.questionId);
    });
    await t('nobody but the owner changes the CEO seat; a model off the allowed list is refused', async () => {
      let r = await M().editChain({ seat: 'agent', set: 'deepseek/deepseek-flash', by: 'Alex', approved: 'Alex, now' }); assert.ok(/owner's call/.test(r.error), JSON.stringify(r));
      r = await M().editChain({ seat: 'eng', set: 'deepseek/deepseek-v4-pro', by: 'Pat Owner' }); assert.ok(/not on the allowed list/.test(r.error), JSON.stringify(r));
    });
    await t('failover: 3 provider errors in a row move the seat down at once, logged (after 64 MB of old runs, never read whole)', async () => {
      const runs = [1, 2, 3].map(i => JSON.stringify({ agentId: 'eng', provider: 'deepseek', model: 'deepseek-flash', reason: 'error', error: 'openai-compatible http 503 upstream', endedAt: T - (4 - i) * MIN }));
      const rf = path.join(root, REL.runs); fs.mkdirSync(path.dirname(rf), { recursive: true });
      const oldRow = JSON.stringify({ agentId: 'eng', provider: 'deepseek', model: 'deepseek-flash', reason: 'done', endedAt: T - 20 * 24 * HOUR, pad: 'p'.repeat(300) }) + '\n';
      const fd = fs.openSync(rf, 'w'); try { const block = Buffer.from(oldRow.repeat(4096)); for (let n = 0; n < 64 * 1024 * 1024; n += block.length) fs.writeSync(fd, block); } finally { fs.closeSync(fd); }
      fs.appendFileSync(rf, runs.join('\n') + '\n');
      const real = fs.readFileSync; let whole = 0; fs.readFileSync = function (f) { if (String(f) === rf) whole++; return real.apply(fs, arguments); };
      const t0 = Date.now(); let r; try { r = await M().tick({ m: openM }); } finally { fs.readFileSync = real; }
      assert.strictEqual(whole, 0, 'runs.jsonl read whole'); assert.ok(Date.now() - t0 < 3000, 'tick took ' + (Date.now() - t0) + ' ms');
      assert.strictEqual(r.moves[0].direction, 'down', JSON.stringify(r)); assert.strictEqual(S.jobs[1].provider, 'claude-cli'); assert.strictEqual(S.roster.eng.provider, 'claude-cli');
      assert.ok(logs.some(l => /MOVE Jo deepseek\/deepseek-flash -> claude-cli\/claude-sonnet-5-5/.test(l)), logs.join('\n'));
      assert.strictEqual(M().moves('eng').slice(-1)[0].direction, 'down');
    });
    await t('the pacer closing Claude moves it to the last entry; MiniMax unconnected is skipped; nothing can run = stay', async () => {
      const closed = Object.assign({}, openM, { claude: { open: false, known: true, hard: true, why: 'over the line' } });
      let r = await M().tick({ m: closed });
      assert.ok(r.all[0].action === 'stay' && /nothing/.test(r.all[0].why), JSON.stringify(r));
      S.providers.custom = true;
      r = await M().tick({ m: closed });
      assert.strictEqual(S.jobs[1].provider, 'custom', JSON.stringify(r));
      assert.ok(/handoff to Alex/.test(r.moves[0].told), JSON.stringify(r));
      assert.ok(/last model in their chain/.test(fs.readFileSync(path.join(root, REL.handoffs, 'to-alex.md'), 'utf8')));
    });
    await t('recovery waits (hysteresis), then moves back up to the primary', async () => {
      w(REL.runs, '');
      T += 2 * MIN; let r = await M().tick({ m: openM });
      assert.strictEqual(S.jobs[1].provider, 'custom'); assert.strictEqual(r.all[0].action, 'wait', JSON.stringify(r));
      T += 31 * MIN; r = await M().tick({ m: openM });
      assert.strictEqual(r.all[0].action, 'wait', JSON.stringify(r));   // the last move was under an hour ago
      T += 30 * MIN; r = await M().tick({ m: openM });
      assert.strictEqual(r.moves[0].direction, 'up', JSON.stringify(r)); assert.strictEqual(S.jobs[1].provider, 'deepseek'); assert.strictEqual(r.moves[0].toIndex, 0);
    });
    await t('a provider still checking its sign-in after a station start is a wait, not a failover (for 10 min)', async () => {
      S.providers.deepseek = false; S.reason = { deepseek: 'checking local sign-in' };
      T += MIN; let r = await M().tick({ m: openM });
      assert.strictEqual(r.all[0].action, 'wait', JSON.stringify(r)); assert.strictEqual(S.jobs[1].provider, 'deepseek', 'moved off while the station was still starting');
      S.providers.deepseek = true; S.reason = {};
      T += MIN; r = await M().tick({ m: openM }); assert.strictEqual(S.jobs[1].provider, 'deepseek'); assert.ok(!r.moves.length, JSON.stringify(r));
      const pv = { deepseek: { configured: false, reason: 'checking local sign-in' } }, e = { provider: 'deepseek', model: 'deepseek-flash' };
      const ctx = st => ({ pol, F: FAILOVER, t: T, m: openM, providers: pv, runs: {}, settling: st });
      assert.ok(M().evaluate('eng', e, ctx({})).settling, 'first seen: settling');
      const late = M().evaluate('eng', e, ctx({ deepseek: T - 11 * MIN }));
      assert.ok(!late.settling && late.hard && /not connected/.test(late.why), 'after 10 min it counts as not connected: ' + JSON.stringify(late));
      assert.ok(M().evaluate('eng', e, Object.assign(ctx({}), { providers: { deepseek: { configured: false, reason: 'credential missing' } } })).hard, 'a missing key is never a wait');
    });
    await t('a running seat is not switched; a metered entry near the rail cannot run', async () => {
      S.jobs[1].inFlight = true; S.providers.deepseek = false;
      let r = await M().tick({ m: openM }); assert.strictEqual(r.all[0].action, 'wait', JSON.stringify(r));
      S.jobs[1].inFlight = false; S.providers.deepseek = true;
      const ev = M().evaluate('eng', { provider: 'deepseek', model: 'deepseek-flash' }, { pol, F: FAILOVER, t: T, m: Object.assign({}, openM, { rail: { pct: 90, pressure: true, holdAtPct: 85 } }), providers: { deepseek: { configured: true } }, runs: {} });
      assert.ok(!ev.ok && /rail/.test(ev.why), JSON.stringify(ev));
    });
    await t('shadow mode logs and changes nothing', async () => {
      const p2 = readJson(path.join(root, REL.policy)); p2.failover = { mode: 'shadow' }; w(REL.policy, p2);
      S.providers.deepseek = false; const n = S.calls.filter(c => c.method === 'POST').length;
      const r = await M().tick({ m: openM }); assert.ok(/would-/.test(r.all[0].action), JSON.stringify(r));
      assert.strictEqual(S.calls.filter(c => c.method === 'POST').length, n);
      delete p2.failover; w(REL.policy, p2); S.providers.deepseek = true;
    });
    await t('show and check report each seat, the primary, what runs now and why', async () => {
      const s = await M().show({ noPacer: true });
      const jo = s.seats.find(x => x.id === 'eng'); assert.strictEqual(jo.primary.key, 'deepseek/deepseek-flash'); assert.strictEqual(jo.now.index, 0); assert.ok(/primary/.test(jo.now.why)); assert.ok(jo.history.length >= 3);
      assert.strictEqual(s.seats.find(x => x.id === 'agent').hasChain, false);
      S.providers.custom = false; const c = await M().check(); assert.strictEqual(c.ok, false); assert.ok(c.problems.some(p => /MiniMax is not connected/.test(p.why)), JSON.stringify(c));
    });
    await t('set --primary keeps the rest of the chain behind it', async () => {
      const r = await M().setPrimary({ seat: 'eng', primary: 'claude-cli/haiku', effort: 'low', by: 'owner' });
      assert.strictEqual(r.ok, true, JSON.stringify(r)); assert.deepStrictEqual(r.chain, ['claude-cli/haiku (low)', 'deepseek/deepseek-flash (high)', 'claude-cli/claude-sonnet-5-5', 'custom/MiniMax-M3.1-Flash']);
      assert.strictEqual(S.jobs[1].model, 'haiku');
    });
    await t('Sprint: a seat with only mechanical items leaves Claude for the next entry of its own chain, and comes back at once', async () => {
      // eng's chain is now claude-cli/haiku, deepseek, claude-cli/sonnet, custom (set --primary above)
      w(REL.sprintEffort, { sprint: true, seats: { eng: 'mechanical' } });
      let r = await M().tick({ m: openM });
      assert.strictEqual(S.jobs[1].provider, 'deepseek', JSON.stringify(r)); assert.ok(/Sprint: every open item is Effort: mechanical/.test(r.moves[0].why), JSON.stringify(r));
      S.providers.deepseek = false; S.providers.custom = false;
      r = await M().tick({ m: openM });
      assert.strictEqual(S.jobs[1].provider, 'claude-cli', 'with no other entry able to run, the chain still runs on Claude: ' + JSON.stringify(r));
      S.providers.deepseek = true;
      r = await M().tick({ m: openM }); assert.strictEqual(S.jobs[1].provider, 'deepseek', JSON.stringify(r));
      // no flapping: reasoning work brings it back to Claude; mechanical again within 15 min keeps it there, after 15 min it moves
      w(REL.sprintEffort, { sprint: true, seats: { eng: 'reasoning' } }); T += 60e3;
      r = await M().tick({ m: openM }); assert.strictEqual(S.jobs[1].provider, 'claude-cli', 'reasoning: back to Claude ' + JSON.stringify(r));
      w(REL.sprintEffort, { sprint: true, seats: { eng: 'mechanical' } }); T += 5 * 60e3;
      r = await M().tick({ m: openM }); assert.strictEqual(S.jobs[1].provider, 'claude-cli', 'mechanical 5 min later: stays on Claude ' + JSON.stringify(r));
      T += 11 * 60e3;
      r = await M().tick({ m: openM }); assert.strictEqual(S.jobs[1].provider, 'deepseek', 'mechanical 16 min later: moves ' + JSON.stringify(r));
      const closed = Object.assign({}, openM, { claude: { open: false, known: true, hard: true, why: 'weekly stop 95%' } });
      w(REL.sprintEffort, { sprint: true, seats: { eng: 'reasoning' } });
      r = await M().tick({ m: closed });
      assert.strictEqual(S.jobs[1].provider, 'deepseek', 'reasoning work, but the pacer\'s Claude stop still holds in Sprint: ' + JSON.stringify(r));
      w(REL.sprintEffort, { sprint: false, seats: {} });
      r = await M().tick({ m: openM });
      assert.strictEqual(S.jobs[1].provider, 'claude-cli', JSON.stringify(r)); assert.strictEqual(S.jobs[1].model, 'haiku'); assert.ok(/back to/.test(r.moves[0].why), JSON.stringify(r));
    });
    await t('delegated worker runs: a dispatch-slice stop leaves the chain alone; a real provider error on one counts', async () => {
      // eng runs claude-cli/haiku (index 0) after the Sprint case; its next entry is deepseek/deepseek-flash
      const cur = () => S.jobs[1].provider + '/' + S.jobs[1].model, key = 'claude-cli/haiku';
      assert.strictEqual(cur(), key);
      const chainBefore = JSON.stringify(readJson(path.join(root, REL.policy)).seats.eng.chain);
      // the station's row for a worker its lead's dispatch wall-clock slice cut off (runs.jsonl, team.dispatch child)
      const child = (i, extra) => JSON.stringify(Object.assign({ runId: 'c' + i, parentRunId: 'lead' + i, delegatedBy: 'agent', wireSource: 'agent', agentId: 'eng', provider: 'claude-cli', model: 'haiku',
        reason: 'cancelled', outcome: 'stopped', failureCode: '', failureStage: '', cancelledWhile: { phase: 'first_byte', waitedMs: 400 }, endedAt: T - (4 - i) * MIN }, extra || {}));
      w(REL.runs, [1, 2, 3].map(i => child(i)).join('\n') + '\n');
      T += MIN; let r = await M().tick({ m: openM });
      assert.strictEqual(r.moves.length, 0, JSON.stringify(r)); assert.strictEqual(cur(), key, 'three slice-stopped worker runs moved the seat: ' + JSON.stringify(r));
      assert.strictEqual(S.roster.eng.provider, 'claude-cli'); assert.strictEqual(JSON.stringify(readJson(path.join(root, REL.policy)).seats.eng.chain), chainBefore, 'chain changed');
      const sh = await M().show({ noPacer: true, seat: 'eng' }); const jo = sh.seats.find(x => x.id === 'eng'); assert.strictEqual(jo.now.index, 0, JSON.stringify(jo.now));
      // a slice stop between real errors neither counts nor breaks the streak: E, E, stop, E is three in a row
      const ev = (rows, x) => M().evaluate('eng', { provider: 'claude-cli', model: 'haiku' }, { pol, F: FAILOVER, t: T, m: openM, providers: { 'claude-cli': { configured: true } }, runs: { eng: rows } });
      const E = (i, child) => Object.assign({ provider: 'claude-cli', model: 'haiku', reason: 'error', failureCode: 'rate_limited', at: T - (10 - i) * MIN }, child ? { parentRunId: 'lead' } : {});
      const stop = (i, top) => Object.assign({ provider: 'claude-cli', model: 'haiku', reason: 'cancelled', failureCode: '', at: T - (10 - i) * MIN }, top ? {} : { parentRunId: 'lead' });
      assert.ok(!ev([E(1, 1), E(2, 1), stop(3), E(4, 1)]).ok, 'a host stop broke the error streak');
      // a budget hold is still the last word when a slice stop came after it
      assert.ok(!ev([Object.assign(E(1), { reason: 'budget', failureCode: '' }), stop(2)]).ok, 'a slice stop hid a budget hold');
      // TODAY'S RULE, KEPT for a top-level run: "cancelled" is not a provider error, so three of them leave the entry able to
      // run, and one between errors ends the streak (E, E, cancelled, E is one error in a row, not three)
      assert.ok(ev([stop(1, 1), stop(2, 1), stop(3, 1)]).ok, 'top-level cancelled runs now count as failures');
      assert.ok(ev([E(1), E(2), stop(3, 1), E(4)]).ok, 'a top-level cancel no longer ends the error streak');
      assert.ok(!hostStoppedChild({ parentRunId: 'x', reason: 'error', failureCode: 'quota_exhausted' }) && !hostStoppedChild({ reason: 'cancelled' }) && hostStoppedChild({ parentRunId: 'x', reason: 'cancelled' }));
      // three real provider errors on worker runs move the seat down at once, exactly as three on top-level runs do
      const codes = [{ failureCode: 'rate_limited', error: 'HTTP 429 rate limit' }, { failureCode: 'overloaded', error: 'overloaded' }, { failureCode: '', error: 'usage limit reached' }];
      w(REL.runs, [1, 2, 3].map(i => child(i, Object.assign({ reason: 'error', outcome: 'failed', cancelledWhile: undefined, endedAt: T - (4 - i) * 10e3 }, codes[i - 1]))).join('\n') + '\n');
      r = await M().tick({ m: openM });
      assert.strictEqual(r.moves.length, 1, JSON.stringify(r)); assert.strictEqual(r.moves[0].direction, 'down'); assert.strictEqual(cur(), 'deepseek/deepseek-flash', JSON.stringify(r));
      assert.ok(/3 provider errors in a row/.test(r.moves[0].why), r.moves[0].why);
      w(REL.runs, '');
    });
    await t('hire default chain: interviewed, candidateDefault, a connected subscription', async () => {
      const ch = hireChain({ provider: 'deepseek', model: 'deepseek-flash', effort: 'high' }, [{ id: 'claude-cli', configured: true }], pol);
      assert.deepStrictEqual(ch.map(keyOf), ['deepseek/deepseek-flash', 'claude-cli/claude-sonnet-5-5', 'openrouter/free']);
      const ch2 = hireChain({ provider: 'claude-cli', model: 'haiku' }, [], pol); assert.deepStrictEqual(ch2.map(keyOf), ['claude-cli/haiku', 'deepseek/deepseek-flash', 'openrouter/free']);
      const off = JSON.parse(JSON.stringify(pol)); off.freeFallback.enabled = false;
      assert.deepStrictEqual(hireChain({ provider: 'claude-cli', model: 'haiku' }, [], off).map(keyOf), ['claude-cli/haiku', 'deepseek/deepseek-flash'], 'the fallback off: no free entry');
      assert.strictEqual(recordHireChain('new1', ch, 'hire.js', root), true); assert.strictEqual(recordHireChain('new1', ch2, 'hire.js', root), false);
      assert.ok(chainedSeats(root).has('new1') && chainedSeats(root).has('eng'));
    });
    await t('openrouter/free: the last entry resolves to a real free model; a failing one is swapped for the next; never metered', async () => {
      const P0 = readJson(path.join(root, REL.policy));
      const pol2 = JSON.parse(JSON.stringify(P0)); pol2.seats = pol2.seats || {};
      pol2.seats.eng = { chain: [{ provider: 'custom', model: 'MiniMax-M3.1-Flash' }, { provider: 'openrouter', model: 'free' }] };
      w(REL.policy, pol2);
      S.providers.openrouter = true; S.providers.custom = false;
      const iso = new Date(T).toISOString();
      w('company/state/free-models.json', { v: 1, at: iso, models: [{ id: 'vendor-a/one:free', tools: true, context: 100 }, { id: 'vendor-b/two:free', tools: true, context: 50 }], ranked: ['vendor-a/one:free', 'vendor-b/two:free'] });
      let r = await M().evaluate('eng', { provider: 'openrouter', model: 'free' }, { pol: pol2, F: FAILOVER, t: T, m: openM, providers: null, runs: {} });
      assert.ok(!r.ok && /no OpenRouter key/.test(r.why), 'no key: cannot run: ' + JSON.stringify(r));
      w('secrets/openrouter-key', 'test-value-not-a-key');
      const railM = Object.assign({}, openM, { rail: { pct: 99, pressure: true, holdAtPct: 85 } });
      r = await M().evaluate('eng', { provider: 'openrouter', model: 'free' }, { pol: pol2, F: FAILOVER, t: T, m: railM, providers: null, runs: {} });
      assert.ok(r.ok && r.resolved.model === 'vendor-a/one:free', 'the daily spend rail never holds a free model: ' + JSON.stringify(r));
      r = await M().tick({ m: openM });
      assert.strictEqual(S.roster.eng.provider, 'openrouter', JSON.stringify(r.all)); assert.strictEqual(S.roster.eng.model, 'vendor-a/one:free');
      assert.strictEqual(S.jobs[1].model, 'vendor-a/one:free', 'the routine names the real model, so its runs are graded on it');
      r = await M().tick({ m: openM }); assert.strictEqual(r.moves.length, 0, 'in place: ' + JSON.stringify(r.moves));
      fs.appendFileSync(path.join(root, REL.runs), JSON.stringify({ agentId: 'eng', provider: 'openrouter', model: 'vendor-a/one:free', reason: 'error', failureCode: 'rate_limited', error: 'openrouter http 429 upstream', endedAt: T - MIN }) + '\n');
      r = await M().tick({ m: openM });
      assert.strictEqual(S.roster.eng.model, 'vendor-b/two:free', 'a free model that just failed is swapped for the next: ' + JSON.stringify(r.all));
      const pk = readJson(path.join(root, FM.PICK_REL)); assert.ok(pk && pk.picks['vendor-b/two:free'] && !pk.picks['vendor-b/two:free'].alternates.includes('vendor-a/one:free'), 'the station\'s in-request alternates leave out the cooling model: ' + JSON.stringify(pk));
      const ra = await M().runnableNow({ m: openM, jobs: S.jobs });
      assert.deepStrictEqual(ra.seats.eng, [{ provider: 'openrouter', model: 'vendor-b/two:free' }], 'the override allowlist names the real model');
      const sh = await M().show({ seat: 'eng', m: openM, jobs: S.jobs });
      assert.strictEqual(sh.seats[0].now.index, 1, 'show: the seat is on its free entry');
      const ck = await M().check(); assert.ok(!ck.problems.some(x => x.entry === 'openrouter/free'), JSON.stringify(ck));
      fs.appendFileSync(path.join(root, REL.runs), JSON.stringify({ agentId: 'eng', provider: 'openrouter', model: 'vendor-b/two:free', reason: 'error', error: 'openrouter http 429 — Rate limit exceeded: free-models-per-day', endedAt: T - 30e3 }) + '\n');
      const runsNow = {}; for (const l of fs.readFileSync(path.join(root, REL.runs), 'utf8').split('\n').slice(-3)) { try { const x = JSON.parse(l); (runsNow[x.agentId] = runsNow[x.agentId] || []).push({ provider: x.provider, model: x.model, reason: x.reason, failureCode: x.failureCode || '', error: x.error, at: x.endedAt }); } catch (_) {} }
      r = await M().evaluate('eng', { provider: 'openrouter', model: 'free' }, { pol: pol2, F: FAILOVER, t: T, m: openM, providers: null, runs: runsNow });
      assert.ok(!r.ok && /daily free-model limit/.test(r.why), 'the daily free limit closes the free entry: ' + JSON.stringify(r));
      const off = JSON.parse(JSON.stringify(pol2)); off.freeFallback.enabled = false;
      r = await M().evaluate('eng', { provider: 'openrouter', model: 'free' }, { pol: off, F: FAILOVER, t: T, m: openM, providers: null, runs: {} });
      assert.ok(!r.ok && r.hard && /off/.test(r.why), 'off: ' + JSON.stringify(r));
      w(REL.policy, P0); S.providers.custom = false; delete S.providers.openrouter;
    });
    await t('provider errors: a code or a provider message counts; an agent-side failure does not', async () => {
      assert.ok(providerError({ reason: 'error', failureCode: 'auth' })); assert.ok(providerError({ reason: 'error', error: 'HTTP 429 rate limit' }));
      for (const code of ['rate_limit', 'model_not_found', 'server_error', 'billing', 'unreachable']) {
        assert.ok(providerError({ reason: 'error', failureCode: code, error: '' }), 'canonical StarNet errorClass code counts: ' + code);
      }
      assert.ok(!providerError({ reason: 'error', failureCode: 'routine_script_failed', error: 'exit 1' })); assert.ok(!providerError({ reason: 'done' }));
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  const bad = cases.filter(c => !c[1]).length;
  console.log(bad ? 'SELFTEST FAILED: ' + bad + ' of ' + cases.length : 'SELFTEST PASSED (' + cases.length + ' cases)');
  return bad ? 1 : 0;
}

/* ---------- command line ---------- */
function args(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) { const s = argv[i]; if (s.startsWith('--')) { const k = s.slice(2), v = argv[i + 1]; if (v != null && !v.startsWith('--')) { a[k] = v; i++; } else a[k] = true; } else a._.push(s); }
  return a;
}
function showText(r) {
  const L = ['Seat model chains (' + r.seats.filter(s => s.hasChain).length + ' of ' + r.seats.length + ' seats have one; station ' + r.station + '; failover ' + r.failover.mode + ')'];
  for (const s of r.seats) {
    L.push('', s.name + ' (' + s.id + ')' + (s.title ? ', ' + s.title : ''));
    L.push('  now: ' + (s.now.model ? keyOf(s.now.model) : 'unknown') + ' — ' + s.now.why);
    s.chain.forEach((e, i) => L.push('  ' + (i === s.now.index ? '>' : ' ') + ' ' + (i + 1) + '. ' + label(e) + (i === 0 ? ' [primary]' : '') + ' — ' + (e.ok ? 'can run' : e.why)));
  }
  L.push('', r.backstop);
  return L.join('\n');
}
async function main(argv) {
  const a = args(argv), cmd = a._[0] || 'show';
  if (cmd === 'selftest' || a.selftest) return selftest();
  const M = makeModels({ dry: !!a.dry, log: cmd === 'tick' ? null : l => console.error(l) });
  const print = (r, text) => console.log(a.json || !text ? JSON.stringify(r, null, 1) : text(r));
  if (cmd === 'show') {
    let seat = null; if (a.seat && a.seat !== true) { seat = M.resolveSeat(a.seat); if (!seat) { console.error('no seat "' + a.seat + '" on the crew'); return 2; } }
    print(await M.show({ seat }), showText); return 0;
  }
  if (cmd === 'check') { const r = await M.check(); print(r, x => x.ok ? 'models check: every chain entry is allowed and connected (' + x.seats + ' seats)' + x.notes.map(n => '\n  note — ' + n.why).join('') : 'models check: ' + x.problems.length + ' problem(s)\n' + x.problems.map(p => '  ' + p.why).join('\n') + x.notes.map(n => '\n  note — ' + n.why).join('')); return r.ok ? 0 : 1; }
  if (cmd === 'tick') {
    let m = null;
    try { const PZ = require('./pacer.js').makePacer({ readOnly: true, quiet: true }); m = await PZ.measure(PZ.loadState(), await PZ.getJobs(), { fetch: false }); } catch (_) { m = null; }
    const r = await M.tick({ m }); print(r); return r.ok ? 0 : 1;
  }
  if (cmd === 'set' || cmd === 'chain') {
    a.seat = a._[1] || a.seat;
    const r = cmd === 'set' ? await M.setPrimary(a) : await M.editChain(a);
    const code = r.code || 0; delete r.code; console.log(JSON.stringify(r, null, 1)); return code;
  }
  if (cmd === 'routable') {
    if (!a._[1]) { const list = M.routableList(); print({ ok: true, models: list }, r => r.models.map(x => (x.routable ? 'on  ' : 'off ') + x.pair + (x.allowed ? '' : ' (not on the allowed list)') + ' — ' + x.why + (x.proven.length ? '; proven ' + x.proven.map(p => 'kind ' + p.kind + ' ' + p.depth).join(', ') : '')).join('\n') || 'no models'); return 0; }
    const r = M.setRoutable({ pair: a._[1], value: a._[2], by: a.by, why: a.why });
    const code = r.code || 0; delete r.code; console.log(JSON.stringify(r, null, 1)); return code;
  }
  console.error('commands: show [--seat s] [--json], routable [<provider/model> on|off --by owner [--why ..]], set <seat> --primary p/m [--effort e] --by <name>, chain <seat> --set|--add|--remove ... --by <name>, check [--json], tick [--dry], selftest');
  return 2;
}

module.exports = { ASKS, fallbackNotice, makeModels, tick, hireChain, recordHireChain, putPrimary, chainedSeats, parseEntry, providerError, hostStoppedChild, FAILOVER, REL };

if (require.main === module) main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(JSON.stringify({ ok: false, error: e.message })); process.exitCode = 1; });
