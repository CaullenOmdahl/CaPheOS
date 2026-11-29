'use strict';
// The blanks left in a charter: {{NAME}} tokens and <instructions to replace>. Used by onboard.js --certify and by
// console/setup.js, so both always report the same count. HTML comments and code are not blanks, nor is <none yet>.
// An <...> blank may wrap across lines (the shipped template's do), but not across an empty line, and a wrapped one
// must end right after its text, so a "<" in prose and a later " >" or quote mark are not read as one blank.
const PH = /\{\{[A-Z_]+\}\}|<(?!none yet>)[A-Za-z](?:[^<>\n]{0,200}>|(?:(?!\n[ \t\r]*\n)[^<>]){0,400}[^<>\s]>)/g;
function placeholders(text) {
  const body = String(text || '').replace(/<!--[\s\S]*?-->/g, '').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  return [...new Set((body.match(PH) || []).map(x => x.replace(/\s+/g, ' ')))];
}
module.exports = { placeholders };
