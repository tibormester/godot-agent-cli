const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

function run(cwd, args, options = {}) {
  // Worktrees nested under a long temp path can exceed Windows' 260-char MAX_PATH
  // during checkout/removal; this config is a no-op off Windows.
  return spawnSync('git', ['-c', 'core.longpaths=true', ...args], {cwd, encoding:'utf8', windowsHide:true, maxBuffer:16 * 1024 * 1024, ...options});
}
function git(cwd, ...args) {
  const result = run(cwd, args);
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || 'Git command failed');
  return result.stdout.trimEnd();
}
function head(cwd) { return git(cwd, 'rev-parse', 'HEAD'); }
function branch(cwd) { return run(cwd, ['symbolic-ref', '-q', 'HEAD']).stdout?.trim() || ''; }
function isAncestor(cwd, base, observed) {
  return run(cwd, ['merge-base', '--is-ancestor', base, observed]).status === 0;
}
function projectChanges(cwd) {
  return git(cwd, 'status', '--porcelain', '--', '.', ':(exclude).gdli', ':(exclude).godot');
}

function candidateDiff(root, base, candidate) {
  if (![base, candidate].every(revision => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision))) throw new Error('Supply full candidate and base revisions');
  if (!isAncestor(root, base, candidate)) throw new Error('Candidate does not descend from its baseline');
  const prefix = git(root, 'rev-parse', '--show-prefix');
  const records = git(root, 'diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', base, candidate).split('\0');
  const changes = [];
  for (let i = 0; i < records.length && records[i]; i += 2) {
    const header = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([A-Z])$/.exec(records[i]);
    const file = records[i + 1];
    if (!header || !file || !file.startsWith(prefix)) throw new Error('Candidate includes changes outside the installed project');
    const relative = file.slice(prefix.length);
    if (!relative || /^(?:\.gdli|\.godot)(?:\/|$)/.test(relative)) throw new Error('Candidate includes local runtime state');
    changes.push({path:relative, status:header[3], mode:header[2] === '000000' ? header[1] : header[2]});
  }
  return changes;
}

function dotnetOutput(cwd, file) {
  if (/^\.godot\/mono\/temp\/(?:bin|obj)\/.+\.dll$/i.test(file)) return true;
  const generatedSource = /(?:AssemblyAttributes|AssemblyInfo|GlobalUsings\.g)\.cs(?:\.uid)?$/;
  if (file.startsWith('.godot/mono/temp/obj/') && generatedSource.test(file)) return true;
  const match = /^(?:(.*)\/)?(bin|obj)\/(.+)$/.exec(file);
  if (!match) return false;
  const project = path.join(cwd,match[1] || '.');
  if (!fs.readdirSync(project,{withFileTypes:true}).some(entry => entry.isFile() && entry.name.endsWith('.csproj'))) return false;
  return /\.(?:dll|pdb|json|cache|props|targets|editorconfig|txt|Up2Date)$/i.test(match[3]) ||
    (match[2] === 'obj' && generatedSource.test(match[3]));
}

function checkerBuildOutputs(cwd) {
  return git(cwd,'ls-files','--others','-z','--','.').split('\0').filter(file => file && dotnetOutput(cwd,file));
}

function checkerChanges(cwd, candidate) {
  if (head(cwd) !== candidate || git(cwd, 'diff', '--name-only', candidate, '--', '.')) return true;
  // Include ignored files: a helper hidden by .gitignore can affect tests too.
  const untracked = git(cwd, 'ls-files', '--others', '-z', '--', '.').split('\0').filter(Boolean);
  const source = /\.(?:gd|gdshader|js|cjs|mjs|ts|tsx|cs|fs|vb|py|ps1|sh|bat|cmd|exe|dll|so|dylib|wasm)$/i;
  function generated(file) {
    // Godot .NET validation builds its project and referenced assemblies here.
    // Keep the exception narrow: executable helpers elsewhere still invalidate
    // the check, including scripts placed inside generated directories.
    if (dotnetOutput(cwd,file)) return true;
    if (source.test(file)) return false;
    if (/^\.godot\//.test(file) || /^\.gdli\/(?:traces\/|\.gdignore$)/.test(file)) return true;
    if (!file.startsWith('.gdli/')) return false;
    const relative=file.slice(6).replace(/^sessions\/[a-z0-9][a-z0-9_-]{0,47}\//,'');
    return /^(?:failures\.log|session\.pending(?:\.[a-f0-9-]{36})?|timing\.json|(?:editor|game)(?:\.(?:pid|port)|-[a-f0-9-]{36}\.port|\.timing\.json(?:\.tmp)?|\.owner\.json(?:\.[a-f0-9-]{36}\.tmp)?)|launch-(?:editor|game)\.log)$/.test(relative) ||
      /^(?:editor|game)\.locks\/\d+-[a-f0-9-]{36}\.lock(?:\.tmp)?$/.test(relative);
  }
  return untracked.some(file => !generated(file));
}

function checkout(root, name, revision) {
  if (!/^[A-Za-z0-9-]+$/.test(name) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error('Invalid worktree identity');
  const folder = path.join(root, '.gdli', 'evolution', 'worktrees');
  const tree = path.join(folder, name);
  const prefix = git(root, 'rev-parse', '--show-prefix');
  fs.mkdirSync(folder, {recursive:true});
  if (!fs.existsSync(tree)) git(root, 'worktree', 'add', '--detach', tree, revision);
  // A retry may resume this stage after its candidate was already committed.
  const registered = fs.realpathSync(git(tree, 'rev-parse', '--show-toplevel'));
  const common = cwd => fs.realpathSync(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (registered !== fs.realpathSync(tree) || common(tree) !== common(root) || branch(tree) ||
      !isAncestor(tree, revision, head(tree))) throw new Error('Unexpected project worktree at ' + tree);
  return {tree, cwd:path.join(tree, prefix), prefix};
}

function pinCandidate(root, work, base, name) {
  // Negative pathspecs passed directly to `git add` can report ignored Godot
  // directories as errors. Enumerate eligible files first, then stage literal
  // NUL-delimited names, including tracked deletions, without runtime output.
  const files = [...new Set(git(work.cwd,'ls-files','--cached','--others','--exclude-standard','-z',
    '--','.',':(exclude).gdli',':(exclude).godot').split('\0').filter(Boolean))];
  if (files.length) {
    const result = run(work.cwd,['--literal-pathspecs','add','--all','--pathspec-from-file=-','--pathspec-file-nul'],
      {input:files.join('\0') + '\0'});
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || 'Could not stage the candidate');
  }
  const staged = run(work.cwd, ['diff', '--cached', '--quiet']).status;
  if (staged !== 0 && staged !== 1) throw new Error('Could not inspect the candidate index.');
  if (staged === 1) {
    git(work.cwd, '-c', 'user.name=GDLI Evolution', '-c', 'user.email=gdli@localhost',
      'commit', '-m', 'GDLI improvement ' + name);
  }
  const candidate = head(work.cwd);
  if (candidate === base) throw new Error('The proposed improvement contains no change.');
  if (!isAncestor(work.tree, base, candidate)) throw new Error('Candidate no longer descends from its assigned baseline.');
  if (!candidateDiff(root, base, candidate).length) throw new Error('The proposed improvement contains no project change.');
  git(root, 'update-ref', 'refs/gdli-evolution/' + name, candidate);
  return candidate;
}

function release(root, work) {
  const parent = fs.realpathSync(path.join(root, '.gdli', 'evolution', 'worktrees'));
  const target = fs.realpathSync(work.tree);
  if (path.dirname(target) !== parent || !fs.statSync(path.join(target, '.git')).isFile()) throw new Error('Invalid worktree cleanup path');
  git(root, 'worktree', 'remove', '--force', target);
}

function mergeCandidate(root, work, base, original, name) {
  if (!isAncestor(root,base,head(root))) throw new Error('Cannot reconcile rewritten project history');
  // An interrupted reviewer may have edited or amended this disposable tree.
  // Recreate Git's merge from its pinned inputs rather than trusting that tree.
  // Untracked evidence is retained; unexpected helpers still fail verification.
  run(work.cwd,['merge','--abort']);
  git(work.cwd,'reset','--hard',base);
  const result=run(work.cwd,['merge','--no-commit','--no-ff','--no-edit',original]);
  if (result.status !== 0) {
    const conflicts=git(work.cwd,'diff','--name-only','--diff-filter=U','-z').split('\0').filter(Boolean);
    run(work.cwd,['merge','--abort']);
    if (conflicts.length) return {conflicts};
    throw new Error(result.error?.message || result.stderr.trim() || 'Git could not prepare the integration');
  }
  if (git(work.cwd,'write-tree') === git(work.cwd,'rev-parse',base+'^{tree}')) {
    run(work.cwd,['merge','--abort']);
    return {alreadyApplied:true};
  }
  git(work.cwd,'-c','user.name=GDLI Evolution','-c','user.email=gdli@localhost','commit','-m','Reconcile GDLI proposal '+name);
  const candidate=head(work.cwd);
  git(root,'update-ref','refs/gdli-evolution/'+name,candidate);
  return {candidate};
}

module.exports = {git, head, branch, isAncestor, projectChanges, candidateDiff, checkerChanges, checkerBuildOutputs, checkout, pinCandidate, release, mergeCandidate};
