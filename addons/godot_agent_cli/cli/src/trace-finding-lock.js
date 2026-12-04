const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {isRunning} = require('./processes');

// Each contender publishes its own claim before looking for other writers.
// Simultaneous arrivals can both retry. A crashed process leaves only its
// uniquely named claim, so two reclaimers cannot remove a new owner's lock.
function withFindingLock(root, findingId, operation) {
  if (!/^F-[a-f0-9-]{36}$/.test(findingId)) throw new Error('Expected a canonical finding ID');
  const dir = path.join(root, '.gdli', 'traces', 'reviews', 'locks', findingId);
  fs.mkdirSync(dir, {recursive:true});
  const name = process.pid + '-' + randomUUID() + '.lock';
  const file = path.join(dir, name);
  fs.writeFileSync(file, '', {flag:'wx', mode:0o600});
  try {
    for (const other of fs.readdirSync(dir)) {
      const match = /^(\d+)-[a-f0-9-]{36}\.lock$/.exec(other);
      if (!match || other === name) continue;
      if (isRunning(Number(match[1]))) {
        throw Object.assign(new Error('Finding is busy. Reload it and retry.'), {code:'FINDING_BUSY'});
      }
      fs.rmSync(path.join(dir, other), {force:true});
    }
    return operation();
  } finally {
    fs.rmSync(file, {force:true});
  }
}

module.exports = {withFindingLock};
