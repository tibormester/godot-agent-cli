const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');

const REF = /^[a-f0-9]{64}$/;
// Only retain short identifiers. A provider may add fields to its shell or DB.
function cleanMetadata(input) {
  const result = {};
  for (const key of ['model', 'reasoning', 'variant']) {
    const value = input?.[key];
    if (typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:@+() -]{0,159}$/.test(value)) result[key] = value;
  }
  if (Object.keys(result).length) return result;
}

function digest(json) { return createHash('sha256').update(json).digest('hex'); }

// Immutable, shared across all calls using the same settings on this UTC day.
// Keeping the dictionary beside the events allows an index rebuild or export.
function saveMetadata(day, settings) {
  const metadata = cleanMetadata(settings);
  if (!metadata) return;
  const json = JSON.stringify(metadata);
  const ref = digest(json);
  const dir = path.join(day, 'metadata');
  const file = path.join(dir, ref + '.json');
  try { if (fs.statSync(file).size === Buffer.byteLength(json) && fs.readFileSync(file, 'utf8') === json) return ref; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  fs.mkdirSync(dir, {recursive: true});
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, json, {flag: 'wx', mode: 0o600});
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, {force: true}); }
  return ref;
}

function loadMetadata(day, ref) {
  if (typeof ref !== 'string' || !REF.test(ref)) return;
  const file = path.join(day, 'metadata', ref + '.json');
  if (fs.statSync(file).size > 2048) throw new Error('Invalid trace metadata size');
  const json = fs.readFileSync(file, 'utf8');
  if (digest(json) !== ref) throw new Error('Invalid trace metadata digest');
  return cleanMetadata(JSON.parse(json));
}

module.exports = {saveMetadata, loadMetadata, cleanMetadata};
