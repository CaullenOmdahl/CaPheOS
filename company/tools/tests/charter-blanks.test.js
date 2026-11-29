'use strict';
// The Setup charter check: a blank that wraps across lines is still a blank (the shipped template's Mandate and
// out-of-scope blanks do), and the console and certify use one detector.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { placeholders } = require('../lib/charter-blanks');
const ROOT = path.resolve(__dirname, '../../..');
const template = fs.readFileSync(path.join(ROOT, 'company/CHARTER.md'), 'utf8');
const named = t => t.replace(/\{\{COMPANY\}\}/g, 'Acme').replace(/\{\{OWNER\}\}/g, 'Pat');
const blank = (t, start) => t.replace(new RegExp('<' + start + '[^<>]*>'), 'Filled in.');

test('a Mandate blank left after the others are replaced is counted and named', () => {
  const found = placeholders(blank(named(template), 'Work the company will not'));
  assert.strictEqual(found.length, 1);
  assert.match(found[0], /^<What the company exists to do/);
});
test('the template reports every blank, and a filled one reports none', () => {
  assert.strictEqual(placeholders(template).length, 4);
  assert.deepStrictEqual(placeholders(blank(blank(named(template), 'Work the company will not'), 'What the company exists')), []);
});
test('comments, code and <none yet> are not blanks', () => {
  assert.deepStrictEqual(placeholders('<!-- <fill\nme> -->\n`roles/<name>.md`\n```\n<a\nb>\n```\n| <none yet> |'), []);
});
test('ordinary prose across lines is not a blank', () => {
  assert.deepStrictEqual(placeholders('Costs stay <budget while revenue\nstays > costs.'), []);
  assert.deepStrictEqual(placeholders('Under <ten staff.\n\nSee the note ->'), []);
  assert.deepStrictEqual(placeholders('Wait <a week\n> quoted line'), []);
});
test('certify and the console use this detector, not their own pattern', () => {
  for (const f of ['company/tools/onboard.js', 'console/setup.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(src, /require\([^)]*charter-blanks/, f);
    assert.doesNotMatch(src, /\\\{\\\{\[A-Z_\]\+\\\}\\\}\|</, f + ' still has its own pattern');
  }
});
