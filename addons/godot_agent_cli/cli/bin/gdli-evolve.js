#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const {parseArgs} = require('node:util');
const {projectRoot} = require('../src/client');
const {PACKED_EVOLUTION, SOURCE_EVOLUTION} = require('../src/install');

async function dispatch(args) {
  // Delegate command and argument parsing to the project's own revision of
  // Evolution. A locally improved command can run with the original npm shim.
  const {values} = parseArgs({args, options:{project:{type:'string'}}, allowPositionals:true, strict:false});
  const root = projectRoot(values.project);
  const local = path.join(root, 'addons/gdli_evolution/cli.js');
  if (fs.existsSync(path.join(root, 'project.godot')) && fs.existsSync(local)) return require(local).main(args);
  if (args.includes('--help') || args[0] === 'help') {
    const bundled = fs.existsSync(path.join(PACKED_EVOLUTION, 'cli.js')) ? PACKED_EVOLUTION : SOURCE_EVOLUTION;
    return require(path.join(bundled, 'cli.js')).main(['help']);
  }
  throw new Error('Run gdli install . from the Godot project, or select its directory with --project DIR.');
}

dispatch(process.argv.slice(2)).then(
  data => console.log(JSON.stringify(data)),
  error => { console.error(JSON.stringify({error:error.message})); process.exitCode = 1; }
);
