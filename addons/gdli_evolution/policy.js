const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const repo = require('./git');

const VERSION = 1;
const DEFAULT_PATHS = [
  'addons/*/gdli_module.gd', 'addons/*/gdli_module.gd.uid',
  'addons/godot_agent_cli/modules/**', 'addons/godot_agent_cli/core/**',
  'addons/godot_agent_cli/cli/**', 'addons/godot_agent_cli/skills/**',
  'addons/godot_agent_cli/docs/**', 'addons/godot_agent_cli/README.md',
  'tests/**',
];
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
function readConfig(root) {
  const file = path.join(root, '.gdli', 'evolution', 'config.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}
function pattern(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || value.includes('\\') || value.startsWith('/') ||
      value.split('/').some(part => !part || part === '.' || part === '..') || /[^A-Za-z0-9_./* -]/.test(value)) {
    throw new Error('delivery.automaticPaths must contain relative project paths with optional * or ** globs');
  }
  return value;
}
function matches(file, glob) {
  const expression = glob.split('**').map(part => part.split('*').map(piece => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
  return new RegExp('^' + expression + '$').test(file);
}
function readPolicy(root, config = readConfig(root)) {
  const input = config.delivery || {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('delivery must be an object');
  const mode = input.mode ?? 'scoped';
  if (!['scoped', 'review'].includes(mode)) throw new Error('delivery.mode must be scoped or review');
  const automaticPaths = input.automaticPaths ?? DEFAULT_PATHS;
  if (!Array.isArray(automaticPaths) || automaticPaths.length > 128) throw new Error('delivery.automaticPaths must be an array of at most 128 paths');
  const runnerPaths = [config.runner?.command,...(config.runner?.args || [])].filter(value=>typeof value==='string' && value && !value.startsWith('-')).flatMap(value=>{
    const relative=path.relative(root,path.resolve(root,value)).replace(/\\/g,'/');
    return relative && relative!=='..' && !relative.startsWith('../') && !path.isAbsolute(relative) ? [relative] : [];
  });
  const policy = {version:VERSION, mode, automaticPaths:[...new Set(automaticPaths.map(pattern))].sort(),runnerPaths:[...new Set(runnerPaths)].sort()};
  // Changes to runner/evaluation configuration invalidate an earlier approval too.
  return {...policy, hash:hash({policy, config})};
}
function protectedReason(file, mode) {
  if (mode === '120000' || mode === '160000') return 'Symlinks and submodules require review';
  if (/^(?:\.gdli|\.godot)(?:\/|$)/i.test(file)) return 'Local policy, evidence and runtime state are protected';
  if (/^addons\/gdli_evolution\//i.test(file)) return 'Evolution controller and evaluation code require review';
  if (/^tests\/(?:evolution[^/]*|trace-(?:health|privacy|revision|store|review|finding|dashboard)[^/]*)/i.test(file)) return 'Controller and security regression checks require review';
  if (/(?:^|\/)(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.codex|\.claude|\.agents|\.opencode|opencode\.json|\.cursor|\.cursorrules|\.mcp\.json|\.npmrc|\.github|\.gitmodules|\.gitattributes)(?:\/|$)/i.test(file)) return 'Agent and repository execution configuration require review';
  if (/(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|pyproject\.toml|requirements[^/]*\.txt|Cargo\.(?:toml|lock)|(?:policy|runner|evaluator|acceptance)\.[^/]+)$/i.test(file)) return 'Dependencies and execution policy require review';
  if (/^addons\/godot_agent_cli\/(?:config\.json|scripts\/|skills\/gdli-check-improvement\/|cli\/dashboard\/|cli\/bin\/gdli-evolve\.js$|cli\/src\/(?:trace-(?:health|revision|store|privacy|finding[^/]*|evidence[^/]*|archive|review|dashboard[^/]*)|processes)\.js$)/i.test(file)) return 'Trusted checker, delivery support and standards require review';
  return null;
}
function classify(root, baseRevision, candidateRevision, acceptanceHash, config) {
  const policy = readPolicy(root, config);
  const files = repo.candidateDiff(root, baseRevision, candidateRevision).map(change => {
    const reason = protectedReason(change.path, change.mode) ||
      (policy.runnerPaths.includes(change.path) ? 'The configured evaluator runner requires review' : null) ||
      (policy.mode === 'review' ? 'Delivery policy requires approval' :
        policy.automaticPaths.some(glob => matches(change.path, glob)) ? null : 'Outside the configured automatic delivery scope');
    return {...change, automatic:!reason, ...(reason && {reason})};
  });
  const reasons = [...new Set(files.filter(file => !file.automatic).map(file => file.reason))];
  if (!files.length) reasons.push('The candidate contains no project changes');
  if (!acceptanceHash) reasons.push('No frozen acceptance contract');
  return {schema:1, mode:reasons.length ? 'approval' : 'automatic', policyHash:policy.hash,
    acceptanceHash:acceptanceHash || null, evaluationHash:null, baseRevision, candidateRevision, files, reasons};
}
function sameBinding(left, right) {
  return Boolean(left && right && ['baseRevision', 'candidateRevision', 'policyHash', 'acceptanceHash', 'evaluationHash'].every(key => (left[key] ?? null) === (right[key] ?? null)));
}
module.exports = {VERSION, DEFAULT_PATHS, readConfig, readPolicy, classify, sameBinding, hash, protectedReason, matches};
