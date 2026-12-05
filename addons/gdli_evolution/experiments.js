const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const archive = require('../godot_agent_cli/cli/src/trace-archive');
const {readIndexedEvents} = require('../godot_agent_cli/cli/src/trace-index');
const {prepareBursts} = require('../godot_agent_cli/cli/src/trace-report');
const {writeJSON} = require('./evaluator');

function references(packet) {
  return {packetId:packet.id, burstIds:packet.bursts.map(b => b.id)};
}

function publishPacket(root, packet) {
  for (;;) {
    const slots = archive.catalog(root, 'experiment');
    const existing = slots.entries.find(entry => entry.id === packet.id);
    if (existing) {
      const saved = archive.loadPacket(root, existing.source, existing.slot);
      if (saved.evolutionJob !== packet.evolutionJob) throw new Error('Experiment packet ID belongs to another job');
      archive.finish(root, saved.id);
      return;
    }
    if (slots.next === null || slots.next > 99999999) throw new Error('Cannot allocate an experiment packet slot');
    // Publish the receipt first. An interruption never leaves a worker-owned
    // packet at the front of the interactive prepare/resume queue.
    const receipt = archive.store(root, 'finished', packet.id + '.json');
    if (!archive.publish(receipt, {packetId:packet.id, at:packet.at}) && !archive.isFinished(root, packet)) {
      throw new Error('Invalid completion receipt for ' + packet.id);
    }
    const slot = String(slots.next).padStart(8, '0') + '.json';
    if (archive.publish(archive.packetFile(root, 'experiment', slot), packet)) return;
    // A manual import or another worker won the slot. Recheck the packet ID.
  }
}

function preserve(root, workRoot, jobKey) {
  if (typeof jobKey !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(jobKey)) throw new Error('Invalid experiment job key');
  const journal = path.join(root, '.gdli', 'evolution', 'jobs', jobKey, 'experiment.json');
  const rows = new Map();
  let previous;
  if (fs.existsSync(journal)) {
    previous = archive.packetById(root, archive.read(journal).packetId);
    if (previous.source !== 'experiment' || previous.evolutionJob !== jobKey) throw new Error('Unexpected experiment packet for ' + jobKey);
    const replay = prepareBursts(previous.events, {source:'experiment', groups:previous.bursts});
    const metadata = new Map(replay.events.map(e => [e.id,e.agentMetadata]));
    for (const event of previous.events) {
      Object.defineProperty(event, 'agentMetadata', {value:metadata.get(event.id)});
      rows.set(event.id, event);
    }
  }
  // Include every surviving worktree event, even if a job outlived live-report retention.
  for (const observedRoot of Array.isArray(workRoot) ? workRoot : [workRoot]) {
    const metrics = {};
    for (const event of readIndexedEvents(observedRoot, '', {source:'experiment', metrics, reindex:true})) rows.set(event.id, event);
    if (metrics.eventsSkipped || metrics.readErrors) throw new Error('Unreadable experiment calls or metadata in ' + observedRoot);
  }
  if (!rows.size) return null;
  const events = [...rows.values()].sort((a,b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  const {bursts} = prepareBursts(events, {source:'experiment'});
  const groups = bursts.map(b => ({id:b.id, eventIds:b.eventIds,
    ...(b.metadata.some(m => m.model || m.reasoning || m.variant) && {metadata:b.metadata})}));
  // Content addressing also covers interrupted starts that later finish and
  // renewed evaluator runs under the same durable job key.
  const executionFile=path.join(root,'.gdli/evolution/jobs',jobKey,'invocation.json');
  const execution=fs.existsSync(executionFile) ? archive.read(executionFile) : undefined;
  const hash = createHash('sha256').update(JSON.stringify([jobKey, events, groups,...(execution ? [execution] : [])])).digest('hex');
  const id = 'E-' + [hash.slice(0,8), hash.slice(8,12), hash.slice(12,16), hash.slice(16,20), hash.slice(20,32)].join('-');
  if (previous?.id === id && archive.isFinished(root, previous)) return references(previous);
  const packet = {schema:1, id, at:new Date().toISOString(), source:'experiment', evolutionJob:jobKey,
    feature:'Evolution ' + jobKey, events, bursts:groups,...(execution && {execution})};
  publishPacket(root, packet);
  const citation = references(packet);
  writeJSON(journal, citation);
  return citation;
}
module.exports = {preserve};
