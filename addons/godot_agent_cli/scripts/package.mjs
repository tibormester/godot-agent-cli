import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const addonPath = 'addons/godot_agent_cli';
const examplePath = 'addons/gdli_plugin_example';
const addon = fileURLToPath(new URL('..', import.meta.url));
const project = path.resolve(addon, '../..');
const dist = path.join(addon, 'dist');
fs.mkdirSync(dist, { recursive: true });
const packed = execSync('npm pack --json --pack-destination dist', { cwd: addon, encoding: 'utf8' });
const [pkg] = JSON.parse(packed);
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-package-'));
try {
  // Both archives ship the same working copy. AssetLib also supports an optional demo.
  for (const { path: relative } of pkg.files) {
    const target = path.join(staging, addonPath, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(addon, relative), target);
  }
  if (fs.existsSync(path.join(project, examplePath))) {
    const names = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', examplePath],
      { cwd: project, encoding: 'utf8' }).split('\0').filter(Boolean);
    for (const name of names) {
      const source = path.join(project, name);
      if (!fs.existsSync(source)) continue;
      const target = path.join(staging, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  }
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd: staging, encoding: 'utf8', windowsHide: true,
  });
  git('init', '--quiet');
  git('add', '-f', 'addons');
  git('update-index', '--chmod=+x', addonPath + '/cli/bin/gdli.js');
  const zip = path.join(dist, pkg.filename.replace(/\.tgz$/, '.zip'));
  git('archive', '--format=zip', '-o', zip, git('write-tree').trim());
  console.log(path.join(dist, pkg.filename) + '\n' + zip);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
