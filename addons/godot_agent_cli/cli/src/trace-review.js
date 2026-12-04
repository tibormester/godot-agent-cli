// Review packets preserve the event metadata used for a finding after live logs rotate.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { buildReport } = require('./trace-report');
const { resolveAlias } = require('./trace-alias');

const SOURCES = ['development', 'test', 'review', 'experiment'];
const KINDS = ['experiment', 'correction', 'decision', 'verification', 'guardrail'];
const store = (root, ...parts) => path.join(root, '.gdli', 'traces', 'reviews', ...parts);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function names(dir) {
  try { return fs.readdirSync(dir).sort(); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
// Publish only a complete file. A concurrent writer wins the same slot exactly once.
function publish(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    try { fs.linkSync(temp, file); return true; }
    catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  } finally { fs.rmSync(temp, { force: true }); }
}
function validateSource(source) {
  if (!SOURCES.includes(source)) throw new Error('Choose a single source: ' + SOURCES.join(', '));
  return source;
}
function packetList(root, source) {
  const sources = source ? [validateSource(source)] : SOURCES;
  return sources.flatMap(s => {
    const dir = store(root, 'packets', s);
    return names(dir).filter(n => /^\d{8}\.json$/.test(n)).map(n => read(path.join(dir, n)));
  });
}
function packetById(root, id) {
  const packets = packetList(root);
  const canonical = resolveAlias(id, packets.map(p => p.id), 'evidence packet');
  return packets.find(p => p.id === canonical);
}
function isFinished(root, p) {
  return fs.existsSync(store(root, 'finished', p.id + '.json'));
}
function finish(root, id) {
  const p = packetById(root, id);
  const file = store(root, 'finished', p.id + '.json');
  publish(file, { packetId: p.id, at: new Date().toISOString() });
  return read(file);
}
function evidence(root, events, options = {}) {
  const source = validateSource(options.source || 'development');
  const batches = packetList(root, source);
  const last = batches.at(-1);
  const pending = last && !isFinished(root, last) ? last : null;
  // A process interrupted during collection may later publish a completed event.
  const previous = new Map();
  for (const batch of batches) for (const e of batch.events) previous.set(e.id, e.outcome);
  const dayAgo = Date.now() - 86400000;
  const fresh = events.filter(e => e.source === source && previous.get(e.id) !== e.outcome &&
    (e.outcome !== 'unknown' || Date.parse(e.at) < dayAgo));
  const report = buildReport(fresh, { source, limit: Math.max(1, fresh.length) });
  const threads = new Set(fresh.map(e => e.threadId).filter(Boolean)).size;
  const reasons = [];
  if (pending) reasons.push('unfinished packet');
  if (report.bursts.length >= (options.minBursts ?? 30) && threads >= (options.minThreads ?? 3)) reasons.push('new activity');
  if ((report.allPatterns || report.patterns).some(p => p.threadCount >= (options.minThreads ?? 3) && p.kind === 'error')) reasons.push('recurring error');
  if (options.feature && fresh.length) reasons.push('feature follow-up');
  return { pending, fresh, report, next: batches.length + 1, due: {
    ready: reasons.length > 0, reasons, pendingPacket: pending?.id || null, source,
    newCalls: fresh.length, newBursts: report.bursts.length, newThreads: threads
  } };
}
function prepare(root, events, options = {}) {
  const state = evidence(root, events, options);
  if (options.importing && state.pending) {
    const ids = new Set(events.filter(e => e.source === state.pending.source).map(e => e.id));
    if (!state.pending.events.some(e => ids.has(e.id))) throw new Error('Finish the open experiment packet ' + state.pending.id + ' before importing another worktree');
  }
  if (state.pending || !state.fresh.length) return state.pending;
  const p = {
    schema: 1, id: 'E-' + randomUUID(), at: new Date().toISOString(), source: state.due.source,
    feature: options.feature || undefined, events: state.fresh,
    bursts: state.report.bursts.map(b => ({ id: b.id, eventIds: b.eventIds }))
  };
  const slot = String(state.next).padStart(8, '0') + '.json';
  const file = store(root, 'packets', p.source, slot);
  return publish(file, p) ? p : read(file);
}
function requiredText(value, field, max = 8000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(field + ' must contain 1–' + max + ' characters');
  }
  return value.trim();
}
function references(root, input) {
  const packet = packetById(root, input.packetId);
  if (!Array.isArray(input.burstIds) || !input.burstIds.length) throw new Error('Cite one or more burstIds from ' + packet.id);
  const known = packet.bursts.map(b => b.id);
  const burstIds = input.burstIds.map(id => resolveAlias(id, known, 'burst in this packet'));
  return { packetId: packet.id, burstIds: [...new Set(burstIds)], source: packet.source };
}
function finding(root, id) {
  if (!/^F-[a-f0-9-]{36}$/.test(id)) {
    const known = names(store(root, 'findings')).filter(name => /^F-[a-f0-9-]{36}$/.test(name));
    id = resolveAlias(id, known, 'finding');
  }
  const dir = store(root, 'findings', id);
  const entries = names(dir).filter(n => /^\d{8}\.json$/.test(n)).map(n => read(path.join(dir, n)));
  if (!entries.length) throw new Error('Unknown finding: ' + id);
  return { ...entries[0], revisions: entries.slice(1) };
}
function findings(root) {
  return names(store(root, 'findings')).filter(id => /^F-[a-f0-9-]{36}$/.test(id) &&
    fs.existsSync(store(root, 'findings', id, '00000000.json'))).map(id => finding(root, id))
    .sort((a, b) => (b.revisions.at(-1)?.at || b.at).localeCompare(a.revisions.at(-1)?.at || a.at));
}
// A headless runner can restart between agents. Derive its next job from the
// saved evidence and history so a finished intake never discards a pending review.
function nextJob(root, events, options) {
  const { due } = evidence(root, events, options);
  let skill, subject, findingId;
  for (const f of findings(root)) {
    if ((f.source || packetById(root, f.packetId).source) !== due.source) continue;
    if (!isFinished(root, { id: f.packetId })) continue;
    const last = f.revisions.filter(r => r.kind !== 'verification').at(-1);
    if (last?.kind === 'guardrail' && last.verdict !== 'simplify') continue;
    skill = last?.kind === 'decision' ? 'gdli-check-improvement' : 'gdli-reconcile-improvements';
    findingId = f.id;
    subject = 'finding ' + f.id;
    break;
  }
  if (!skill && due.ready) {
    skill = 'gdli-review-evidence';
    subject = due.pendingPacket ? 'packet ' + due.pendingPacket : 'new ' + due.source + ' evidence';
  }
  if (!skill) return { ready: false, due };
  const skillFile = path.resolve(__dirname, '..', '..', 'skills', skill, 'SKILL.md');
  let prompt = 'Work in the current Godot project. Follow the skill in ' + JSON.stringify(skillFile) +
    ' for ' + subject + '. Use node ' + JSON.stringify(require.resolve('../bin/gdli.js')) + ' for gdli commands.';
  if (skill === 'gdli-review-evidence') {
    prompt += ' Prepare with --source ' + due.source + (options.feature ? ' and feature label ' + JSON.stringify(options.feature) : '') + '.';
  }
  prompt += ' Record the outcome through the GDLI review commands. End this run after this stage.';
  return { ready: true, skill, subject, findingId, packetId: skill === 'gdli-review-evidence' ? due.pendingPacket : undefined, prompt };
}
function record(root, input, codexContext) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a finding or revision object');
  const attributed = input.by === undefined ? {} : { by: requiredText(input.by, 'by', 100) };
  const at = new Date().toISOString();
  if (!input.findingId) {
    const id = 'F-' + randomUUID();
    const first = { id, at, ...attributed, ...references(root, input), claim: requiredText(input.claim, 'claim', 1600) };
    if (codexContext?.length) first.codexContext = codexContext;
    if (input.note) first.note = requiredText(input.note, 'note');
    publish(store(root, 'findings', id, '00000000.json'), first);
    return { id, revision: 0, kind: 'finding' };
  }
  const current = finding(root, input.findingId);
  if (!KINDS.includes(input.kind)) throw new Error('Choose a revision kind: ' + KINDS.join(', '));
  const refs = input.packetId !== undefined || input.burstIds !== undefined ? references(root, input) : {};
  const revision = current.revisions.length + 1;
  const value = { at, ...attributed, kind: input.kind, note: requiredText(input.note, 'note'), ...refs };
  if (codexContext?.length) value.codexContext = codexContext;
  if (input.verdict !== undefined) {
    if (input.kind !== 'guardrail' || !['keep', 'simplify', 'reject'].includes(input.verdict)) throw new Error('A guardrail verdict is keep, simplify, or reject');
    value.verdict = input.verdict;
  }
  const slot = String(revision).padStart(8, '0') + '.json';
  if (!publish(store(root, 'findings', current.id, slot), value)) throw new Error('Finding changed concurrently. Read it and retry.');
  return { id: current.id, revision, kind: value.kind };
}
module.exports = { SOURCES, packetById, packetList, isFinished, finish, evidence, prepare, nextJob, finding, findings, record };
