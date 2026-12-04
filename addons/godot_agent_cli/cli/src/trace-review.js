// Review packets preserve the event metadata used for a finding after live logs rotate.
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { buildReport, short } = require('./trace-report');
const { resolveAlias } = require('./trace-alias');
const { withFindingLock } = require('./trace-finding-lock');
const { SOURCES, SLOT, PACKET, store, directory, read, publish, issue, validateSource, validTime,
  cacheFile, cacheRead, cacheWrite, stamp,
  allEntries, catalog, priorOutcomes, loadPacket, packetFile, packetById, packetSummaries,
  finish, isFinished } = require('./trace-archive');
const KINDS = ['experiment', 'correction', 'decision', 'verification', 'guardrail'];
const FINDING = /^F-[a-f0-9-]{36}$/;
const VERDICTS = ['keep', 'simplify', 'reject'];
const DISPOSITIONS = ['accept', 'reject', 'defer', 'merge'];

// Before structured dispositions, all decisions were handed to an independent checker.
function reviewSkill(entry) {
  if (entry?.kind === 'decision') {
    return entry.disposition === undefined || entry.disposition === 'accept' ? 'gdli-check-improvement' : null;
  }
  if (entry?.kind === 'guardrail') {
    if (!VERDICTS.includes(entry.verdict)) return 'gdli-check-improvement';
    if (entry.verdict !== 'simplify') return null;
  }
  return 'gdli-reconcile-improvements';
}

function lastReviewEntry(finding) {
  return finding.revisions.filter(entry => entry.kind !== 'verification').at(-1);
}

function packetList(root, source) {
  const entries = source ? catalog(root, source).entries : allEntries(root);
  return entries.map(p => loadPacket(root, p.source, p.slot));
}
function evidence(root, events, options = {}) {
  const source = validateSource(options.source || 'development');
  const archive = catalog(root, source);
  const pending = archive.entries.find(p => !p.finished) || null;
  // A process interrupted during collection may later publish a completed event.
  const selected = events.filter(e => e?.source === source &&
    (options.importing || source !== 'development' || !e.reviewActivity));
  const previous = priorOutcomes(root, source, archive.entries, selected);
  const dayAgo = Date.now() - 86400000;
  const fresh = selected.filter(e => previous.get(e.id) !== e.outcome &&
    (options.importing || e.outcome !== 'unknown' || Date.parse(e.at) < dayAgo));
  const report = buildReport(fresh, { source, limit: Math.max(1, fresh.length) });
  const threads = new Set(fresh.map(e => e.threadId).filter(Boolean)).size;
  const standalone = report.bursts.filter(b => !b.threadId).length;
  const attributed = report.bursts.length - standalone;
  const minimumBursts = options.minBursts ?? 30;
  const reasons = [];
  if (pending) reasons.push('unfinished packet');
  if (standalone >= minimumBursts || (attributed >= minimumBursts && threads >= (options.minThreads ?? 3))) reasons.push('new activity');
  if ((report.allPatterns || report.patterns).some(p => p.threadCount >= (options.minThreads ?? 3) && p.kind === 'error')) reasons.push('recurring error');
  if (options.feature && fresh.length) reasons.push('feature follow-up');
  return { pending, fresh, report, next: archive.next, entries: archive.entries, due: {
    ready: reasons.length > 0, reasons, pendingPacket: pending?.id || null, source,
    newCalls: fresh.length, newBursts: report.bursts.length, newStandaloneBursts: standalone, newThreads: threads
  } };
}
function prepare(root, events, options = {}, retry = true) {
  const state = evidence(root, events, options);
  if (state.next === null) throw new Error('Cannot enumerate archive slots for ' + state.due.source + '. Check gdli traces status.');
  if (state.pending) {
    const open = loadPacket(root, state.pending.source, state.pending.slot);
    if (options.importing) {
      const ids = new Set(events.filter(e => e.source === open.source).map(e => e.id));
      if (!open.events.some(e => ids.has(e.id))) throw new Error('Finish the open experiment packet ' + open.id + ' before importing another worktree');
      if (state.fresh.length) throw new Error('The worktree has ' + state.fresh.length + ' additional or updated experiment calls. Finish ' + open.id + ' and import again before removing the worktree.');
    }
    return open;
  }
  if (!state.fresh.length) return null;
  const p = {
    schema: 1, id: 'E-' + randomUUID(), at: new Date().toISOString(), source: state.due.source,
    feature: options.feature || undefined, events: state.fresh,
    bursts: state.report.bursts.map(b => ({id: b.id, eventIds: b.eventIds,
      ...(b.metadata?.some(m => m.model || m.reasoning || m.variant) ? {metadata: b.metadata} : {})}))
  };
  if (state.next > 99999999) throw new Error('Packet directory has reached its slot limit');
  const slot = String(state.next).padStart(8, '0') + '.json';
  // If a concurrent prepare published this slot, recheck ownership and freshness.
  if (publish(packetFile(root, p.source, slot), p)) return p;
  if (retry) return prepare(root, events, options, false);
  throw new Error('Packet slot already occupied. Check the archive and retry.');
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
function readFinding(root, id, slots) {
  const dir = store(root, 'findings', id);
  const entries = [], warnings = [];
  if (slots[0] !== '00000000.json') {
    const error = new Error('Unknown finding or missing original claim: ' + id);
    if (slots.length) issue(root, 'read-finding', error, dir);
    throw error;
  }
  for (const slot of slots) {
    const file = path.join(dir, slot);
    const original = slot === '00000000.json';
    try {
      const value = read(file);
      if (!value || !validTime(value.at)) throw new Error('Invalid review timestamp');
      if (original && (value.id !== id || typeof value.claim !== 'string' || !value.claim.trim())) throw new Error('Invalid original claim');
      if (!original && (!KINDS.includes(value.kind) || typeof value.note !== 'string' || !value.note.trim())) throw new Error('Invalid revision kind or note');
      if (value.disposition !== undefined && (value.kind !== 'decision' || !DISPOSITIONS.includes(value.disposition))) throw new Error('Invalid decision disposition');
      if (value.source !== undefined && !SOURCES.includes(value.source)) throw new Error('Invalid review source');
      if (original || value.packetId !== undefined || value.burstIds !== undefined) {
        if (typeof value.packetId !== 'string' || !PACKET.test(value.packetId) || !Array.isArray(value.burstIds) || !value.burstIds.length ||
            !value.burstIds.every(b => typeof b === 'string' && b.length)) throw new Error('Invalid evidence citation');
      }
      for (const key of ['transcriptContext', 'codexContext']) {
        if (value[key] !== undefined && (!Array.isArray(value[key]) ||
          !value[key].every(c => typeof c?.burstId === 'string' && c.context &&
            Array.isArray(c.context.evidence) && c.context.evidence.every(e => e && typeof e.text === 'string')))) {
          delete value[key];
          issue(root, 'read-finding', new Error('Invalid saved context'), file);
        }
      }
      entries.push(value);
    } catch (error) {
      issue(root, 'read-finding', error, file);
      if (original) throw new Error('Cannot read original finding ' + file + ': ' + error.message);
      warnings.push('Unreadable revision ' + slot);
    }
  }
  const nextRevision = Number(slots.at(-1).slice(0, 8)) + 1;
  if (slots.length !== nextRevision) {
    const error = new Error('Finding history is missing a numbered revision');
    issue(root, 'read-finding', error, dir);
    warnings.push(error.message);
  }
  const result = {...entries[0], revision: nextRevision - 1, revisions: entries.slice(1)};
  if (warnings.length) result.warnings = warnings;
  Object.defineProperty(result, 'nextRevision', {value: nextRevision});
  return result;
}
function findingId(root, id) {
  if (typeof id !== 'string') throw new Error('Supply a finding ID or alias');
  if (FINDING.test(id)) return id;
  const known = directory(root, store(root, 'findings'), 'read-finding') || [];
  return resolveAlias(id, known.filter(name => FINDING.test(name)), 'finding');
}
function finding(root, id) {
  id = findingId(root, id);
  const files = directory(root, store(root, 'findings', id), 'read-finding') || [];
  return readFinding(root, id, files.filter(name => SLOT.test(name)));
}

// The listing and scheduler need citation IDs and disposition, not the notes or
// transcript excerpts. Recheck each revision's stat so in-place edits are seen.
function findingHeaders(root, {source, packetId} = {}) {
  const file = cacheFile(root, 'findings', 'catalog');
  const before = cacheRead(file), current = {};
  const folder = store(root, 'findings');
  const ids = (directory(root, folder, 'read-finding') || []).filter(name => FINDING.test(name));
  let dirty = ids.length !== Object.keys(before).length;
  let sources;
  const selected = [];
  for (const id of ids) {
    const dir = path.join(folder, id);
    try {
      const files = directory(root, dir, 'read-finding');
      if (!files) continue;
      const slots = files.filter(name => SLOT.test(name));
      const version = slots.map(slot => slot + '/' + stamp(path.join(dir, slot))).join('|');
      let head = before[id];
      if (head?.stamp !== version || (!head.invalid && (!Number.isSafeInteger(head.revision) || !validTime(head.at) || !Array.isArray(head.packetIds) || typeof head.claim !== 'string'))) {
        dirty = true;
        try {
          const f = readFinding(root, id, slots);
          const last = lastReviewEntry(f);
          head = {stamp: version, revision: f.revision, at: f.revisions.at(-1)?.at || f.at, source: f.source,
            claim: short(f.claim.replace(/\s+/g, ' '), 170), latestKind: f.revisions.at(-1)?.kind,
            packetIds: [...new Set([f.packetId, ...f.revisions.map(r => r.packetId).filter(Boolean)])],
            kind: last?.kind, verdict: last?.verdict, disposition: last?.disposition, incomplete: Boolean(f.warnings?.length)};
        } catch (error) {
          issue(root, 'read-finding', error, dir);
          head = {stamp: version, invalid: true};
        }
      }
      current[id] = head;
      if (head.invalid) continue;
      let origin = head.source;
      if (!origin) {
        sources ??= new Map(allEntries(root).map(p => [p.id, p.source]));
        origin = sources.get(head.packetIds[0]);
        if (!origin) issue(root, 'read-finding', new Error('Missing evidence packet ' + head.packetIds[0]), dir);
      }
      if (packetId ? head.packetIds.includes(packetId) : !source || source === 'all' || source === origin) {
        selected.push({...head, id, source: origin});
      }
    } catch (error) { dirty = true; issue(root, 'read-finding', error, dir); }
  }
  if (dirty) cacheWrite(file, current);
  return selected.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
}
function findingPage(root, {source, packetId, offset = 0, limit} = {}) {
  const headers = findingHeaders(root, {source, packetId});
  const items = headers.slice(offset, limit === undefined ? undefined : offset + limit);
  return {items, matched: headers.length};
}
function findings(root, options) {
  const results = [];
  for (const head of findingPage(root, options).items) {
    try {
      const f = finding(root, head.id);
      f.source = head.source;
      results.push(f);
    } catch (error) { issue(root, 'read-finding', error, store(root, 'findings', head.id)); }
  }
  return results;
}
// A headless runner can restart between agents. Derive its next job from the
// saved evidence and history so a finished intake never discards a pending review.
function nextJob(root, events, options = {}) {
  const { due, entries } = evidence(root, events, options);
  const finished = new Set(entries.filter(p => p.finished).map(p => p.id));
  let skill, subject, findingId, expectedRevision;
  for (const f of findingHeaders(root, {source: due.source})) {
    if (f.incomplete || !finished.has(f.packetIds[0])) continue;
    skill = reviewSkill(f);
    if (!skill) continue;
    findingId = f.id;
    expectedRevision = f.revision;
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
    ' for ' + subject + '. Set GDLI_TRACE_REVIEW=1 for GDLI commands and their child processes in this review. Use node ' +
    JSON.stringify(require.resolve('../bin/gdli.js')) + ' for gdli commands.';
  if (skill === 'gdli-review-evidence') {
    prompt += ' Prepare with --source ' + due.source + (options.feature ? ' and feature label ' + JSON.stringify(options.feature) : '') + '.';
  } else {
    prompt += ' Your assignment covers finding revision ' + expectedRevision + '. Include "expectedRevision": ' +
      expectedRevision + ' in your decision or guardrail JSON. If that revision changed, stop and request a fresh job.';
  }
  prompt += ' Record the outcome through the GDLI review commands. End this run after this stage.';
  return { ready: true, skill, subject, findingId, expectedRevision, packetId: skill === 'gdli-review-evidence' ? due.pendingPacket : undefined, prompt };
}
function record(root, input, transcriptContext) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a finding or revision object');
  const attributed = input.by === undefined ? {} : { by: requiredText(input.by, 'by', 100) };
  const at = new Date().toISOString();
  if (input.findingId === undefined) {
    if (['kind', 'verdict', 'disposition', 'expectedRevision'].some(key => input[key] !== undefined)) throw new Error('Supply findingId to record a revision or verdict');
    const id = 'F-' + randomUUID();
    const first = { id, at, ...attributed, ...references(root, input), claim: requiredText(input.claim, 'claim', 1600) };
    if (transcriptContext?.length) first.transcriptContext = transcriptContext;
    if (input.note !== undefined) first.note = requiredText(input.note, 'note');
    if (!publish(store(root, 'findings', id, '00000000.json'), first)) throw new Error('Finding ID already exists. Retry the record command.');
    return { id, revision: 0, kind: 'finding' };
  }
  const id = findingId(root, input.findingId);
  return withFindingLock(root, id, () => appendRevision(root, finding(root, id), input, at, attributed, transcriptContext));
}

function appendRevision(root, current, input, at, attributed, transcriptContext) {
  if (!KINDS.includes(input.kind)) throw new Error('Choose a revision kind: ' + KINDS.join(', '));
  const refs = input.packetId !== undefined || input.burstIds !== undefined ? references(root, input) : {};
  const revision = current.nextRevision;
  if (revision > 99999999) throw new Error('Finding history has reached its revision limit');
  const value = { at, ...attributed, kind: input.kind, note: requiredText(input.note, 'note'), ...refs };
  if (transcriptContext?.length) value.transcriptContext = transcriptContext;
  if (input.kind === 'guardrail' || input.verdict !== undefined) {
    if (input.kind !== 'guardrail' || !VERDICTS.includes(input.verdict)) throw new Error('A guardrail verdict is required: keep, simplify, or reject');
    value.verdict = input.verdict;
  }
  if (input.kind === 'decision' || input.disposition !== undefined) {
    if (input.kind !== 'decision' || !DISPOSITIONS.includes(input.disposition)) throw new Error('A decision disposition is required: accept, reject, defer, or merge');
    value.disposition = input.disposition;
  }
  if (input.kind === 'decision' || input.kind === 'guardrail' || input.expectedRevision !== undefined) {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error('Supply the expectedRevision from the job or finding you reviewed.');
    if (input.expectedRevision !== current.revision) throw new Error('Finding changed since revision ' + input.expectedRevision + '. Read the new history and request a fresh job.');
    if (current.warnings?.length) throw new Error('Repair the incomplete finding history before reviewing it.');
    value.expectedRevision = input.expectedRevision;
  }
  if (input.kind === 'guardrail' && reviewSkill(lastReviewEntry(current)) !== 'gdli-check-improvement') {
    throw new Error('The finding has no candidate awaiting an independent checker.');
  }
  const slot = String(revision).padStart(8, '0') + '.json';
  if (!publish(store(root, 'findings', current.id, slot), value)) throw new Error('Finding changed concurrently. Read it and retry.');
  return { id: current.id, revision, kind: value.kind };
}
module.exports = { SOURCES, packetById, packetList, packetSummaries, isFinished, finish, evidence, prepare, nextJob, finding, findingPage, findings, record };
