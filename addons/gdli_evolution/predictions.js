const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function fullRevision(value) {
  if (typeof value !== 'string' || !SHA.test(value)) throw new Error('Expected a full Git commit SHA');
  return value;
}

function validatePrediction(input) {
  if (input && (input.script !== undefined || input.rubric !== undefined)) {
    if (input.metric !== undefined || input.maxRate !== undefined) throw new Error('Choose a metric or a window script/rubric');
    return require('./flexible-prediction').validate(input);
  }
  if (!input || typeof input.verb !== 'string' || !input.verb.trim() || input.verb.length > 160) {
    throw new Error('Prediction needs a GDLI verb');
  }
  if (input.target !== undefined && !['game','editor','auto','both'].includes(input.target)) throw new Error('Invalid prediction target');
  if (!['errorRate','retryRate'].includes(input.metric)) throw new Error('Choose errorRate or retryRate');
  if (!Number.isFinite(input.maxRate) || input.maxRate < 0 || input.maxRate >= 1) throw new Error('maxRate must be at least 0 and less than 1');
  if (!Number.isSafeInteger(input.minSamples) || input.minSamples < 1) throw new Error('minSamples must be a positive integer');
  return {evaluator:'gdli-outcomes-v1', metric:input.metric, verb:input.verb.trim(), ...(input.target && {target:input.target}),
    maxRate:input.maxRate, minSamples:input.minSamples};
}

// Only persist metadata needed to reproduce the denominator and retry linkage.
// A retry requires an observed non-overlapping repeat of the verb in the same
// caller/session and target, within a minute after the preceding failed call.
function comparable(event, prediction) {
  if (event.source !== 'development' || event.reviewActivity || event.verb !== prediction.verb ||
      (prediction.target && event.target !== prediction.target) || !['ok','error'].includes(event.outcome) ||
      typeof event.id !== 'string' || !event.id || !Number.isFinite(Date.parse(event.at))) return null;
  const sample = {id:event.id, at:event.at, outcome:event.outcome, target:event.target};
  if (event.projectRevision) sample.projectRevision = event.projectRevision;
  if (prediction.metric === 'retryRate') {
    if ((!event.threadId && !event.gdliSession) || !Number.isFinite(event.durationMs) || event.durationMs < 0) return null;
    sample.scope = JSON.stringify([event.harness || null, event.threadId || null, event.gdliSession || null, event.target]);
    sample.durationMs = event.durationMs;
  }
  return sample;
}

function chronological(a, b) { return Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id); }

function classify(sample, metric, prior) {
  if (metric === 'errorRate') return sample.outcome === 'error';
  const previous = prior.get(sample.scope);
  if (!previous || previous.outcome !== 'error' || previous.projectRevision !== sample.projectRevision) return false;
  const previousStart = Date.parse(previous.at);
  const start = Date.parse(sample.at);
  const gap = start - previousStart - previous.durationMs;
  return start > previousStart && gap >= 0 && gap <= 60000;
}

function summarize(samples, metric) {
  const count = samples.length;
  const adverse = samples.filter(s => s.adverse).length;
  return {metric, samples:count, adverse, rate:count ? adverse / count : null};
}

function baseline(packet, prediction, baseRevision) {
  const samples = [], prior = new Map();
  for (const event of packet.events) {
    if (event.projectRevision && event.projectRevision !== baseRevision) continue;
    const sample = comparable(event, prediction);
    if (sample) samples.push(sample);
  }
  for (const sample of samples.sort(chronological)) {
    sample.adverse = classify(sample, prediction.metric, prior);
    if (sample.scope) prior.set(sample.scope, sample);
  }
  return {...summarize(samples, prediction.metric), source:'packet', packetId:packet.id, baseRevision,
    unversioned:samples.filter(s => !s.projectRevision).length};
}

module.exports = {SHA, fullRevision, validatePrediction, comparable, chronological, classify, summarize, baseline};
