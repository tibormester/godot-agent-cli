const fs = require('fs');
const path = require('path');

function validSession(name) {
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) {
    throw new Error('GDLI_SESSION must be a portable name of 1–48 lowercase letters, digits, hyphens or underscores, starting with a letter or digit');
  }
  return name;
}

function currentSession() {
  return validSession(process.env.GDLI_SESSION || 'default');
}

function sessionDir(root, session = currentSession()) {
  validSession(session);
  return session === 'default' ? path.join(root, '.gdli') : path.join(root, '.gdli', 'sessions', session);
}

function canonicalProject(root) {
  return fs.realpathSync.native(root);
}

function sameProject(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  try {
    return path.relative(canonicalProject(a), canonicalProject(b)) === '';
  } catch {
    return false;
  }
}

function matchesIdentity(actual, expected) {
  if (!actual || !Number.isInteger(actual.pid) || actual.pid <= 1 ||
      !Number.isInteger(actual.port) || actual.port < 1 || actual.port > 65535 ||
      typeof actual.launch_id !== 'string' || !sameProject(actual.project, expected.project)) return false;
  return ['session', 'mode', 'pid', 'port', 'launch_id'].every((key) =>
    expected[key] == null || actual[key] === expected[key]);
}

module.exports = { validSession, currentSession, sessionDir, canonicalProject, sameProject, matchesIdentity };
