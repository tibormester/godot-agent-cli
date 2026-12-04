const {runScript} = require('./script-runtime');
const evaluator = 'gdli-window-v1';
const clean = value => value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
const fields = ['id','at','harness','gdliSession','playtestBoundary','threadId','toolCallId','source','verb','verbOrigin',
  'cliVersion','projectRevision','target','outcome','stage','code','evalMode'];

function nonempty(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(field + ' must be nonempty and at most ' + max + ' characters');
  return value.trim();
}
function validate(input) {
  if (!input.script && !input.rubric) throw new Error('A flexible prediction requires a script, rubric, or both');
  const minSamples = input.minSamples ?? 1, maxEvents = input.maxEvents ?? Math.max(128, minSamples);
  if (!Number.isSafeInteger(minSamples) || !Number.isSafeInteger(maxEvents) || minSamples < 1 ||
      maxEvents < minSamples || maxEvents > 512) throw new Error('Choose 1 <= minSamples <= maxEvents <= 512');
  if (input.target !== undefined && !['editor','game','both','auto'].includes(input.target)) throw new Error('Invalid prediction target');
  if (input.includeCommands !== undefined && typeof input.includeCommands !== 'boolean') throw new Error('includeCommands must be boolean');
  if (input.verb !== undefined && input.verbs !== undefined) throw new Error('Use verb or verbs');
  const verbs = input.verbs ?? (input.verb === undefined ? [] : [input.verb]);
  if (!Array.isArray(verbs) || verbs.length > 64) throw new Error('verbs must be an array with at most 64 items');
  const rule = {evaluator, minSamples, maxEvents, verbs:[...new Set(verbs.map(v => nonempty(v, 160, 'verb')))],
    ...(input.target && {target:input.target}), ...(input.includeCommands && {includeCommands:true})};
  if (input.statement !== undefined) rule.statement = nonempty(input.statement, 2000, 'statement');
  if (input.rubric !== undefined) rule.rubric = nonempty(input.rubric, 8000, 'rubric');
  if (input.script !== undefined) {
    rule.script = nonempty(input.script, 16384, 'script');
    runScript(rule.script, [], {}, true);
  }
  return rule;
}

function project(event, rule) {
  if (!event || event.source !== 'development' || event.reviewActivity || !['ok','error'].includes(event.outcome) ||
      typeof event.id !== 'string' || !event.id || !Number.isFinite(Date.parse(event.at)) ||
      (rule.verbs.length && !rule.verbs.includes(event.verb)) || (rule.target && rule.target !== event.target)) return null;
  const row = {}, truncated = [];
  function add(key, value, limit = 512) {
    if (typeof value !== 'string') return;
    if (value.length > limit) truncated.push(key);
    row[key] = clean(value.slice(0,limit));
  }
  for (const key of fields) add(key, event[key]);
  if (Number.isFinite(event.durationMs)) row.durationMs = event.durationMs;
  if (rule.includeCommands) {
    add('command', event.command, 2048);
    add('intent', event.intent, 240);
  }
  if (event.agentMetadata) {
    const metadata = {};
    for (const key of ['model','reasoning','variant']) {
      if (typeof event.agentMetadata[key] === 'string') metadata[key] = clean(event.agentMetadata[key].slice(0,200));
    }
    if (Object.keys(metadata).length) row.agentMetadata = metadata;
  }
  if (truncated.length) row.truncated = truncated;
  return row;
}

function judgment(input, events) {
  if (!input || !['pass','fail','insufficient'].includes(input.outcome)) throw new Error('Expected a pass, fail or insufficient outcome');
  const rationale = nonempty(input.rationale, 8000, 'judgment rationale');
  const ids = input.eventIds === undefined && input.outcome === 'insufficient' ? [] : input.eventIds;
  if (!Array.isArray(ids) || (input.outcome !== 'insufficient' && !ids.length)) {
    throw new Error('A pass or fail requires eventIds from the evaluated window');
  }
  const known = new Set(events.map(e => e.id));
  if (ids.some(id => !known.has(id))) throw new Error('Judgment cites an event outside its evidence window');
  return {outcome:input.outcome, rationale, eventIds:[...new Set(ids)]};
}

function check(rule, events, baseline) {
  return judgment(runScript(rule.script, events, baseline), events);
}

module.exports = {evaluator, validate, project, judgment, check};
