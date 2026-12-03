const { identify, resolvePorts } = require('./client');
const { currentSession } = require('./sessions');
const { readOwner, isRunning, identifyOwner } = require('./processes');

async function discover(root, mode, session = currentSession()) {
  const owner = readOwner(root, mode, session);
  if (owner && isRunning(owner.pid)) {
    return identifyOwner(root, mode, session, owner);
  }
  const port = resolvePorts(root, session)[mode];
  return identify(port, { project: root, session, mode }, 1000, true);
}

module.exports = { discover };
