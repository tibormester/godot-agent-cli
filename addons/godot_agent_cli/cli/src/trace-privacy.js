const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { recordIssue } = require('./trace-diagnostics');

function marker(root, name) { return path.join(root, '.gdli', 'traces', name); }
function readMarker(root, file) {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.isFile()) return true;
    recordIssue(root, 'read-parameter-setting', { code: 'INVALID_MARKER' }, file);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) recordIssue(root, 'read-parameter-setting', error, file);
  }
  return false;
}
function capturesParameters(root) {
  if (readMarker(root, marker(root, 'parameters-off')) !== undefined) return false;
  const local = readMarker(root, marker(root, 'capture-parameters'));
  if (local !== undefined) return local;
  const file = path.join(root, 'addons', 'godot_agent_cli', 'config.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).captureParameters === true; }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) recordIssue(root, 'read-parameter-setting', error, file);
    return false;
  }
}
function setCaptureParameters(root, enable) {
  const on = marker(root, 'capture-parameters'), off = marker(root, 'parameters-off');
  const file = enable ? on : off, opposite = enable ? off : on;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (readMarker(root, file) !== true) throw new Error('Move the invalid parameter setting before changing capture: ' + file);
  }
  const previous = readMarker(root, opposite);
  if (previous === true) fs.rmSync(opposite, {force:true});
  if (enable && previous === false) throw new Error('Move the invalid parameter setting before enabling capture: ' + opposite);
}

// Called by management commands only. Git knows about nested projects, global rules,
// tracked files and exclusions in .git/info/exclude.
function privacyWarnings(root) {
  if (!capturesParameters(root)) return [];
  const warnings = [];
  const git = args => spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 3000 });
  const ignored = git(['check-ignore', '-q', '--', '.gdli']);
  const tracked = git(['ls-files', '--', '.gdli/']);
  if (ignored.status !== 0 || tracked.status !== 0 || tracked.stdout.trim()) {
    warnings.push('Parameter capture is on. Git protection for .gdli/ is missing, incomplete, or could not be verified. Check your ignore rules and already tracked files.');
  }
  if (!fs.statSync(path.join(root, '.gdli', '.gdignore'), { throwIfNoEntry: false })?.isFile()) {
    warnings.push('Parameter capture is on. An explicit Godot exclusion can be set with an empty .gdli/.gdignore file. Git requires its own ignore rule.');
  }
  return warnings;
}

module.exports = { capturesParameters, setCaptureParameters, privacyWarnings };
