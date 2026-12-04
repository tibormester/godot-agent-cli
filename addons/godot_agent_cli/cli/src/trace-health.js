const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const addon = 'addons/godot_agent_cli';
const standards = addon + '/skills/gdli-check-improvement/references/standards.md';
const checker = addon + '/cli/src/trace-health.js';
const manifests = ['package.json', addon + '/package.json'];
const evolution = 'addons/gdli_evolution';
const paths = [addon, evolution, ':(glob)addons/*/gdli_module.gd', 'tests', 'package.json'];
const scope = 'GDLI and Evolution add-ons, project command modules, repository tests and root package.json';

function git(root, args) {
  return spawnSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
}

function groupOf(file) {
  if (file.startsWith('tests/')) return 'tests';
  if (file.startsWith(addon + '/skills/')) return 'skills';
  if (/\.(js|cjs|mjs|gd)$/.test(file) || file === addon + '/config.json') return 'runtime';
  return 'other';
}

// Use numstat for tracked files and count untracked text without staging it.
function changeList(root, sha) {
  const diff = git(root, ['diff', '--numstat', '-z', '--relative', '--no-renames',
    '--no-ext-diff', '--no-textconv', sha, '--', ...paths]);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]);
  if (diff.status !== 0 || untracked.status !== 0) throw new Error('Git could not enumerate the scoped changes.');
  const changes = diff.stdout.split('\0').filter(Boolean).map((record) => {
    const [, inserted, deleted, file] = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    return { file, added: Number(inserted), removed: Number(deleted) };
  });
  for (const file of untracked.stdout.split('\0').filter(Boolean)) {
    const absolute = path.join(root, file);
    const stat = fs.lstatSync(absolute);
    let added = NaN;
    if (stat.isFile() && stat.size <= 1024 * 1024) {
      const bytes = fs.readFileSync(absolute);
      if (!bytes.includes(0)) {
        added = 0;
        for (const byte of bytes) if (byte === 10) added++;
        if (bytes.length && bytes[bytes.length - 1] !== 10) added++;
      }
    }
    changes.push({ file, added, removed: 0 });
  }
  return changes;
}

function dependencies(text) {
  if (!text) return {};
  const pkg = JSON.parse(text);
  return { ...pkg.dependencies, ...pkg.optionalDependencies };
}

function checkHealth(root, base = 'HEAD') {
  const result = {
    status: 'unavailable', base: null, scope, groups: {}, largest: [], addedDependencies: [],
    standards: 'unbaselined', notes: [],
  };
  const ref = git(root, ['rev-parse', '--verify', '--end-of-options', base + '^{commit}']);
  if (ref.status !== 0) {
    result.notes.push('Cannot resolve the requested base to a Git commit in this project.');
    return result;
  }
  const sha = ref.stdout.trim();
  result.base = sha;
  try {
    const changes = changeList(root, sha);
    for (const group of ['runtime', 'skills', 'tests', 'other']) {
      result.groups[group] = { files: 0, added: 0, removed: 0, unmeasured: 0 };
    }
    for (const change of changes) {
      const group = result.groups[groupOf(change.file)];
      group.files++;
      if (Number.isFinite(change.added) && Number.isFinite(change.removed)) {
        group.added += change.added;
        group.removed += change.removed;
      } else {
        group.unmeasured++;
      }
    }
    result.largest = changes.filter((c) => c.added > c.removed)
      .sort((a, b) => (b.added - b.removed) - (a.added - a.removed)).slice(0, 5);
    // Git's :./ prefix resolves a blob relative to the project, including nested projects.
    const inBase = git(root, ['cat-file', '-e', sha + ':./' + standards]).status === 0;
    if (inBase) result.standards = changes.some((c) => c.file === standards) ? 'changed' : 'unchanged';
    for (const file of manifests.filter((name) => changes.some((c) => c.file === name))) {
      const previous = git(root, ['show', sha + ':./' + file]);
      const baseline = dependencies(previous.status === 0 ? previous.stdout : '');
      const candidate = path.join(root, file);
      const current = dependencies(fs.existsSync(candidate) ? fs.readFileSync(candidate, 'utf8') : '');
      for (const name of Object.keys(current)) {
        if (!Object.hasOwn(baseline, name)) result.addedDependencies.push({ file, name });
      }
    }
    result.status = 'measured';
    if (result.standards === 'unbaselined') result.notes.push('The base commit has no review standards. Establish a maintainer-owned baseline.');
    if (result.addedDependencies.length) result.notes.push('Justify each new runtime dependency against the demonstrated benefit.');
    if (changes.some((c) => c.file === checker)) result.notes.push('Checker changed. Run the checker from a trusted checkout against this candidate.');
    if (changes.some(c => c.file.startsWith(evolution + '/'))) {
      result.notes.push('Evolution controller or evaluation changed. Explicit delivery approval is required.');
    }
    if (result.notes.length) result.status = 'review';
    if (result.standards === 'changed') {
      result.status = 'blocked';
      result.notes.push('The candidate changes the maintainer-owned standards.');
    }
  } catch (error) {
    result.status = 'unavailable';
    result.notes.push('Could not measure the complete comparison. Check Git access, changed paths and package manifests.');
  }
  return result;
}

function renderHealth(result) {
  const lines = [`Health ${result.status} · base ${result.base || 'unresolved'}`, result.scope];
  for (const [name, group] of Object.entries(result.groups)) {
    lines.push(`${name}  ${group.files} files  +${group.added} -${group.removed}  ${group.unmeasured} unmeasured`);
  }
  lines.push(`Standards ${result.standards}`);
  for (const item of result.largest) lines.push(`Growth  ${JSON.stringify(item.file)}  +${item.added} -${item.removed}`);
  for (const item of result.addedDependencies) lines.push(`New runtime dependency  ${JSON.stringify(item.name)}  ${item.file}`);
  return [...lines, ...result.notes].join('\n');
}

module.exports = { checkHealth, renderHealth };
