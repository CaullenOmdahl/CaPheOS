/* lib/kimi-endpoint.js — where this company's Kimi Code / Moonshot API key lives.
 *
 * ONE SOURCE OF TRUTH: company/company.json `providers.kimi`:
 *   { "region": "cn" }                           (Kimi Code China: https://api.kimi.com/coding/v1)
 *   { "region": "global" }                       (Kimi Code Global: https://api.kimi.ai/coding/v1)
 *   { "region": "moonshot-global" }              (Moonshot AI Global: https://api.moonshot.ai/v1)
 *   { "region": "moonshot-cn" }                  (Moonshot AI China: https://api.moonshot.cn/v1)
 *   { "region": "custom", "baseUrl": "https://…/v1", "other"?: true }
 */
'use strict';
const fs = require('fs');
const path = require('path');

const REGIONS = {
  cn: {
    id: 'cn', label: 'Kimi Code (China)',
    what: 'Kimi Code key from kimi.com (mainland China).',
    baseUrl: 'https://api.kimi.com/coding/v1',
    keyUrl: 'https://www.kimi.com/code/console',
  },
  global: {
    id: 'global', label: 'Kimi Code (Global)',
    what: 'Kimi Code key from kimi.ai (outside mainland China).',
    baseUrl: 'https://api.kimi.ai/coding/v1',
    keyUrl: 'https://www.kimi.ai/code/console',
  },
  'moonshot-global': {
    id: 'moonshot-global', label: 'Moonshot AI (Global)',
    what: 'Moonshot platform API key from platform.moonshot.ai.',
    baseUrl: 'https://api.moonshot.ai/v1',
    keyUrl: 'https://platform.moonshot.ai/console/api-keys',
  },
  'moonshot-cn': {
    id: 'moonshot-cn', label: 'Moonshot AI (China)',
    what: 'Moonshot platform API key from platform.moonshot.cn.',
    baseUrl: 'https://api.moonshot.cn/v1',
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
  },
};
const CUSTOM = { id: 'custom', label: 'Custom', what: 'A different OpenAI-compatible address or proxy.' };
const DEFAULT_REGION = 'cn';
const ORDER = ['cn', 'global', 'moonshot-global', 'moonshot-cn'];
const KIMI_HOST = /(^|\.)(kimi\.(com|ai)|moonshot\.(ai|cn))$/i;

function customUrl(raw, other) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return { ok: false, code: 'missing-url', error: 'enter the endpoint URL (starting with https://)' };
  let u; try { u = new URL(s); } catch (_) { return { ok: false, code: 'bad-url', error: 'that is not a valid URL' }; }
  if (u.protocol !== 'https:') return { ok: false, code: 'https-required', error: 'a custom Kimi endpoint must use https://' };
  if (u.username || u.password || u.search || u.hash) return { ok: false, code: 'bad-url', error: 'leave off credentials, query parameters and #fragments from the URL' };
  const warnings = [];
  const isKnown = KIMI_HOST.test(u.hostname);
  if (!isKnown && !other) return { ok: false, code: 'unknown-host', error: 'that is not a Kimi or Moonshot address (' + u.hostname + '). Tick "This is not a Kimi address" if you meant to send the key there.' };
  if (!isKnown) warnings.push('non-kimi-host');
  return { ok: true, baseUrl: u.origin + u.pathname.replace(/\/+$/, ''), warnings };
}

function resolve(input) {
  if (input && typeof input === 'object' && input.region !== undefined) {
    const region = String(input.region || '').trim().toLowerCase();
    if (REGIONS[region]) return Object.assign({ ok: true }, REGIONS[region], { custom: false, warnings: [], stored: true });
    if (region !== 'custom') return { ok: false, error: 'the Kimi endpoint is cn, global, moonshot-global, moonshot-cn or custom (not "' + region.slice(0, 20) + '")' };
    const u = customUrl(input.baseUrl, input.other === true);
    if (!u.ok) return u;
    return {
      ok: true, region: 'custom', label: 'Custom', custom: true, other: input.other === true,
      baseUrl: u.baseUrl, keyUrl: REGIONS[DEFAULT_REGION].keyUrl, warnings: u.warnings, stored: true,
    };
  }
  return Object.assign({}, REGIONS[DEFAULT_REGION], { ok: true, custom: false, warnings: [], stored: false });
}

function fromConfig(cfg) {
  const raw = cfg && cfg.providers && cfg.providers.kimi;
  if (!raw || typeof raw !== 'object') return Object.assign({}, REGIONS[DEFAULT_REGION], { ok: true, custom: false, warnings: [], stored: false });
  const r = resolve(raw);
  if (!r.ok) return Object.assign({}, REGIONS[DEFAULT_REGION], { ok: true, custom: false, warnings: ['invalid-stored-endpoint'], problem: r.error, stored: true });
  return Object.assign({ ok: true }, r);
}

function read(root) {
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(root, 'company', 'company.json'), 'utf8')); } catch (_) {}
  return fromConfig(cfg);
}

function entryOf(ep, by) {
  const out = { region: ep.region };
  if (ep.region === 'custom') { out.baseUrl = ep.baseUrl; if (ep.other) out.other = true; }
  if (by) out.setBy = by;
  out.setAt = new Date().toISOString();
  return out;
}

const same = (a, b) => !!(a && b && a.region === b.region && (a.region !== 'custom' || (a.baseUrl === b.baseUrl && !!a.other === !!b.other)));
const plain = ep => ep.region === 'custom' ? 'Custom address' + (ep.other ? ' (not Kimi)' : '') : ep.label;
const choices = () => ORDER.map(id => {
  const r = REGIONS[id];
  return { id: r.id, label: r.label, what: r.what, baseUrl: r.baseUrl, keyUrl: r.keyUrl };
}).concat([CUSTOM]);

function storedKey(root) {
  for (const rel of [path.join('.starnet-data', 'workspaces', '.secrets', 'engine-keys.json'), path.join('secrets', 'kimi-key')]) {
    const p = path.join(root, rel);
    try {
      const raw = fs.readFileSync(p, 'utf8');
      if (rel.endsWith('.json')) {
        const j = JSON.parse(raw);
        const k = (j['kimi-key'] && j['kimi-key'].key) || (j.providers && j.providers['kimi-key'] && j.providers['kimi-key'].key);
        if (k) return String(k).trim();
      } else if (raw.trim()) return raw.trim();
    } catch (_) {}
  }
  return '';
}

module.exports = { REGIONS, ORDER, DEFAULT_REGION, resolve, fromConfig, read, entryOf, same, plain, choices, storedKey };
