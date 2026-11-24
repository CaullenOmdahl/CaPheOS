#!/usr/bin/env node
/* company/patches/tests/0030.test.js — verify patch 0030 adds the API-key `kimi-key` provider cleanly */
'use strict';
const assert = require('assert');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..', '..');
const RECORD = path.join(REPO, 'company', 'patches', '0030-kimi-key-provider.diff');
const SC = require('./starnet-copy');

const src = SC.findSource(process.argv.includes('--starnet') ? process.argv[process.argv.indexOf('--starnet') + 1] : null);
if (!src) {
  console.log('SKIP 0030.test.js: no StarNet checkout (set CAPHEOS_STARNET_SRC or pass --starnet)');
  process.exit(0);
}

const { dir, applied } = SC.prepare(src, RECORD, 'capheos-0030-');
console.log('0030.test.js: ' + applied);

const reg = require(path.join(dir, 'sidecar', 'providers', 'registry.js'));
const kimiKey = reg.getProviderProfile('kimi-key');
assert.ok(kimiKey, 'kimi-key profile must exist');
assert.strictEqual(kimiKey.id, 'kimi-key');
assert.strictEqual(kimiKey.authType, 'api_key');
assert.strictEqual(kimiKey.keyRequired, true);
assert.strictEqual(kimiKey.requiresBaseUrl, true);
assert.strictEqual(kimiKey.adapter, 'openai-compatible');
assert.strictEqual(kimiKey.replayReasoningContent, true);
assert.strictEqual(kimiKey.wireReasoningEffort, true);
assert.strictEqual(reg.normalizeProviderId('kimicode'), 'kimi-key');
assert.strictEqual(reg.normalizeProviderId('moonshot-api'), 'kimi-key');

const kimiOauth = reg.getProviderProfile('kimi');
assert.ok(kimiOauth, 'existing kimi OAuth profile must stay intact');
assert.strictEqual(kimiOauth.authType, 'oauth_device_code');
console.log('0030.test.js: all checks passed');
