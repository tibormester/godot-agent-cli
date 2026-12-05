const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {publish} = require('../godot_agent_cli/cli/src/trace-archive');

const ID = /^F-[a-f0-9-]{36}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const HASH = /^[a-f0-9]{64}$/;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
function text(value, name, max = 8000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    throw new Error('Invalid acceptance ' + name);
  }
  return value.trim();
}
function stable(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
  throw new Error('Acceptance values must be JSON');
}
function hash(value) { return createHash('sha256').update(stable(value)).digest('hex'); }

// These are replay descriptions for sandboxed agents, never commands executed by
// this module or by the delivery host. In particular, node -e / shell snippets
// cannot masquerade as a trusted test template.
function command(input, custom) {
  if (!input || !['gdli','node','npm','godot'].includes(input.tool) || !Array.isArray(input.args) ||
      !input.args.length || input.args.length > 64 || input.args.some(a => typeof a !== 'string' || a.length > 2048 || /[\x00-\x1f]/.test(a)) ||
      !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 100 || input.timeoutMs > 120000) {
    throw new Error('Acceptance command needs a known tool, explicit arguments and a 100..120000ms timeout');
  }
  const args = input.args;
  if (!custom) {
    const localFile = a => !a.startsWith('-') && !/^(?:[a-z]:|\/|\\)/i.test(a) && !a.split(/[\\/]/).includes('..') && !/(?:^|[\\/])(?:\.git|\.gdli|\.godot)(?:[\\/]|$)/.test(a);
    if (input.tool === 'node' && (args[0] !== '--test' || args.length < 2 || args.slice(1).some(a => !localFile(a) || !/\.(?:c|m)?js$/.test(a)))) {
      throw new Error('Trusted node replay only permits --test followed by project test files');
    }
    if (input.tool === 'npm' && !(args.length === 1 && args[0] === 'test') &&
        !(args.length === 2 && args[0] === 'run' && ['test','check','lint'].includes(args[1]))) {
      throw new Error('Trusted npm replay only permits test, run test, run check or run lint');
    }
    if (input.tool === 'gdli' && !['inspect','get','query','snapshot','diff','check','status','verbs','validate'].includes(args[0])) {
      throw new Error('Choose an observational GDLI command for trusted replay');
    }
    if (input.tool === 'godot' && (!args.includes('--headless') || args.some(a => !['--headless','--editor','--quit','--path','.'].includes(a)))) {
      throw new Error('Trusted Godot replay only permits a headless editor import/check');
    }
  }
  return {tool:input.tool, args:[...args], timeoutMs:input.timeoutMs};
}

function validate(input) {
  if (!input || !['trusted-replay','custom'].includes(input.kind) || !Array.isArray(input.checks) || !input.checks.length || input.checks.length > 16) {
    throw new Error('Acceptance needs a kind and 1..16 frozen replay checks');
  }
  const custom = input.kind === 'custom', ids = new Set();
  const checks = input.checks.map(c => {
    if (!c || typeof c.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(c.id) || ids.has(c.id) ||
        !['pass','fail'].includes(c.baselineExpected) || c.candidateExpected !== 'pass') throw new Error('Invalid or duplicate acceptance check');
    ids.add(c.id);
    const assertion = c.assertion;
    let normalized;
    if (c.template === 'exit-code-v1' && assertion && Number.isSafeInteger(assertion.exitCode) && assertion.exitCode >= 0 && assertion.exitCode <= 255) {
      normalized = {exitCode:assertion.exitCode};
    } else if (c.template === 'gdli-json-v1' && c.command?.tool === 'gdli' && assertion &&
        typeof assertion.path === 'string' && /^(?:[a-zA-Z0-9_-]+)(?:\.[a-zA-Z0-9_-]+)*$/.test(assertion.path) &&
        !assertion.path.split('.').some(k => ['__proto__','prototype','constructor'].includes(k)) && own(assertion,'equals')) {
      stable(assertion.equals);
      normalized = {path:assertion.path, equals:JSON.parse(JSON.stringify(assertion.equals))};
    } else if (custom && c.template === 'custom' && assertion) {
      normalized = {rubric:text(assertion.rubric,'rubric')};
    } else throw new Error('Unsupported acceptance template or assertion');
    return {id:c.id, template:c.template, command:command(c.command,custom), assertion:normalized,
      baselineExpected:c.baselineExpected, candidateExpected:'pass'};
  });
  if (!custom && !checks.some(c => c.baselineExpected === 'fail')) throw new Error('Trusted replay must reproduce at least one baseline failure');
  const spec = {kind:input.kind, objective:text(input.objective,'objective'), checks};
  if (stable(spec).length > 64000) throw new Error('Acceptance specification is too large');
  return spec;
}

function file(root,state) {
  if (!ID.test(state.id) || !Number.isSafeInteger(state.cycle) || state.cycle < 1) throw new Error('Invalid acceptance identity');
  return path.join(root,'.gdli','evolution','acceptance',state.id,String(state.cycle).padStart(8,'0') + '.json');
}
function contract(input) {
  if (!input || input.schema !== 1 || !ID.test(input.findingId) || !Number.isSafeInteger(input.cycle) || input.cycle < 1 ||
      !Number.isFinite(Date.parse(input.createdAt)) || !HASH.test(input.hash || '')) throw new Error('Invalid frozen acceptance contract');
  const spec = validate(input);
  const content = {schema:1,findingId:input.findingId,cycle:input.cycle,...spec};
  if (hash(content) !== input.hash) throw new Error('Frozen acceptance hash does not match its criteria');
  return {...content,createdAt:input.createdAt,hash:input.hash};
}
function load(root,state) {
  let input;
  try { input = JSON.parse(fs.readFileSync(file(root,state),'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const saved = contract(input);
  if (saved.findingId !== state.id || saved.cycle !== state.cycle) throw new Error('Acceptance belongs to another finding cycle');
  return saved;
}
function freeze(root,state,input) {
  const content = {schema:1,findingId:state.id,cycle:state.cycle,...validate(input)};
  const saved = {...content,createdAt:new Date().toISOString(),hash:hash(content)};
  const existing = load(root,state);
  if (existing) {
    if (existing.hash !== saved.hash) throw new Error('Acceptance criteria are frozen for this cycle; explicitly reopen before changing them');
    return existing;
  }
  if (!publish(file(root,state),saved)) {
    const winner = load(root,state);
    if (winner?.hash !== saved.hash) throw new Error('Another acceptance specification was frozen for this cycle');
    return winner;
  }
  return saved;
}

function outcome(check, receipt) {
  if (receipt.timedOut) return 'fail';
  if (check.template === 'exit-code-v1') return receipt.exitCode === check.assertion.exitCode ? 'pass' : 'fail';
  if (check.template === 'gdli-json-v1') {
    let value = receipt.output;
    for (const key of check.assertion.path.split('.')) {
      if (!value || typeof value !== 'object' || !own(value,key)) return 'fail';
      value = value[key];
    }
    return receipt.exitCode === 0 && stable(value) === stable(check.assertion.equals) ? 'pass' : 'fail';
  }
  if (!['pass','fail'].includes(receipt.outcome)) throw new Error('Custom replay requires a checker-reported outcome');
  return receipt.outcome;
}
function normalizeReceipt(check,input,events,revision) {
  if (!input || !Number.isSafeInteger(input.exitCode) || input.exitCode < 0 || input.exitCode > 255 || input.timedOut !== false ||
      !Array.isArray(input.evidenceIds) || input.evidenceIds.length > 128 ||
      input.evidenceIds.some(id => typeof id !== 'string' || !id || id.length > 300)) throw new Error('Replay needs a completed exit code, timeout result and evidence citations');
  const receipt = {exitCode:input.exitCode,timedOut:false,evidenceIds:[...new Set(input.evidenceIds)],rationale:text(input.rationale,'replay rationale')};
  if (check.template === 'gdli-json-v1') {
    stable(input.output);
    if (stable(input.output).length > 64000) throw new Error('Replay output is too large');
    receipt.output = JSON.parse(JSON.stringify(input.output));
  }
  receipt.outcome = outcome(check,{...receipt,outcome:input.outcome});
  if (input.outcome !== undefined && input.outcome !== receipt.outcome) throw new Error('Replay outcome contradicts its recorded output');
  const expectedCommand = check.command.tool + ' ' + check.command.args.join(' ');
  // Current traces normally record outcomes, not complete result JSON. A supplied
  // JSON value or a completed process receipt without GDLI events is useful to a
  // human reviewer but cannot automatically authenticate itself. Empty citations
  // must never ground automatic delivery through Array.every's vacuous truth.
  receipt.grounded = check.template === 'exit-code-v1' && check.command.tool === 'gdli' && check.assertion.exitCode === 0 &&
    receipt.evidenceIds.length > 0 &&
    receipt.evidenceIds.every(id => {
      const event = events.get(id);
      return event && event.source === 'experiment' && event.reviewActivity === true && ['ok','error'].includes(event.outcome) &&
        event.projectRevision === revision &&
        Number.isFinite(event.durationMs) && event.durationMs >= 0 && event.durationMs <= check.command.timeoutMs &&
        event.command === expectedCommand && event.outcome === (receipt.exitCode === 0 ? 'ok' : 'error');
    });
  return receipt;
}
function verify(input,proof,binding = {}) {
  const saved = contract(input);
  if (!proof || proof.acceptanceHash !== saved.hash || !SHA.test(proof.baseRevision || '') || !SHA.test(proof.candidateRevision || '') ||
      proof.baseRevision !== binding.baseRevision || proof.candidateRevision !== binding.candidateRevision ||
      !Array.isArray(proof.checks) || proof.checks.length !== saved.checks.length) throw new Error('Replay proof is not bound to the frozen acceptance and exact revisions');
  const events = new Map((binding.events || []).map(e => [e.id,e]));
  const used = new Set();
  const checks = saved.checks.map(check => {
    const matches = proof.checks.filter(c => c?.id === check.id);
    if (matches.length !== 1) throw new Error('Replay proof must cover each frozen check exactly once');
    const item = matches[0];
    const baseline = normalizeReceipt(check,item.baseline,events,proof.baseRevision), candidate = normalizeReceipt(check,item.candidate,events,proof.candidateRevision);
    for (const receipt of [baseline,candidate]) for (const id of receipt.evidenceIds) {
      if (used.has(id)) throw new Error('A replay event cannot count for both revisions or checks');
      used.add(id);
    }
    if (baseline.outcome !== check.baselineExpected || candidate.outcome !== check.candidateExpected) throw new Error('Replay did not reproduce the frozen baseline/candidate expectations');
    return {id:check.id,baseline,candidate};
  });
  const result = {schema:1,acceptanceHash:saved.hash,baseRevision:proof.baseRevision,candidateRevision:proof.candidateRevision,
    method:'checker-reported-replay',grounded:checks.every(c => c.baseline.grounded && c.candidate.grounded),checks};
  return {...result,hash:hash(result)};
}
function automatic(input,proof,binding = {}) {
  try {
    const saved = contract(input);
    const verified = verify(saved,proof,binding);
    return saved.kind === 'trusted-replay' && verified.grounded;
  } catch { return false; }
}

module.exports = {validate,contract,load,freeze,verify,automatic,hash};
