'use strict';
// Setup's control for the `liveness` check: a new owner clears it from the browser, with no terminal.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const setup = require('../../../console/setup');

function rig(enabled, fail) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-alarm-'));
  fs.mkdirSync(path.join(root, 'company', 'state'), { recursive: true });
  if (enabled) fs.writeFileSync(path.join(root, 'company', 'state', 'modules.json'), JSON.stringify({ enabled: { liveness: { at: 'x' } } }));
  const calls = [];
  const s = setup({ co: { p: (...a) => path.join(root, ...a), config: {}, localParts: () => ({ date: '2026-01-01', time: '09:00' }) }, owner: () => 'Pat',
    HttpError: class extends Error { constructor(status, msg) { super(msg); this.status = status; } },
    runApi: async (name, args) => { calls.push([name, ...args].join(' ')); if (fail === name) throw new Error('refused'); return { ok: true }; } });
  const route = s.routes.find(r => r[0] === 'POST' && r[1].test('/api/setup/alarm'));
  return { calls, log: () => { try { return fs.readFileSync(path.join(root, 'company', 'work', 'decisions.md'), 'utf8'); } catch (_) { return ''; } }, press: () => route[2]({}, {}, {}), done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
test('off: switches the module on as the owner, then sends the test alert', async () => {
  const r = rig(false); try {
    assert.deepStrictEqual(await r.press(), { ok: true, enabledNow: true });
    assert.deepStrictEqual(r.calls, ['module.js enable liveness --by Pat --json', 'liveness.js ping']);
    assert.match(r.log(), /Pat \(owner\) switched on the alarm/);
  } finally { r.done(); }
});
test('already on: only sends the test alert', async () => {
  const r = rig(true); try { await r.press(); assert.deepStrictEqual(r.calls, ['liveness.js ping']); } finally { r.done(); }
});
test('a refused switch-on is reported and no test is sent', async () => {
  const r = rig(false, 'module.js'); try { await assert.rejects(r.press(), /refused/); assert.strictEqual(r.calls.length, 1); } finally { r.done(); }
});
test('a test message that is not delivered is an error in plain words, not a success', async () => {
  const r = rig(true, 'liveness.js'); try { await assert.rejects(r.press(), e => e.status === 502 && /could not be sent/.test(e.message)); } finally { r.done(); }
});
test('the failed liveness row shows the control', () => {
  const ui = fs.readFileSync(path.resolve(__dirname, '../../../console/ui/js/screens/setup.js'), 'utf8');
  assert.match(ui, /c\.id === 'liveness' \? alarmFix\(c, err\)/);
  assert.match(ui, /post\('\/setup\/alarm'\)/);
});
