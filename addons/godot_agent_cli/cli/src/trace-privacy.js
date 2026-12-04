const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { recordIssue } = require('./trace-diagnostics');

function marker(root) { return path.join(root, '.gdli', 'traces', 'capture-parameters'); }
function capturesParameters(root) {
  const file = marker(root);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isFile()) return true;
    recordIssue(root, 'read-parameter-setting', { code: 'INVALID_MARKER' }, file);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) recordIssue(root, 'read-parameter-setting', error, file);
  }
  return false;
}
function setCaptureParameters(root, enable) {
  const file = marker(root);
  if (enable) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!capturesParameters(root)) throw new Error('Move the invalid parameter setting before enabling capture: ' + file);
    }
  } else if (capturesParameters(root)) fs.unlinkSync(file);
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
