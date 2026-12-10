const test = require('node:test');
const assert = require('node:assert/strict');
const {settleAllowanceMs} = require('../addons/godot_agent_cli/cli/src/timing');

test('snapshot-free waits receive the same timeout allowance as marked and diffed waits', () => {
  for (const [flag,value] of [['--ticks','60'],['--physics','60'],['--time','1']]) {
    const allowance = settleAllowanceMs([flag,value]);
    assert.ok(allowance >= 1000,flag + ' must allow time for the requested wait');
    assert.equal(settleAllowanceMs(['--mark','checkpoint',flag,value]),allowance);
    assert.equal(settleAllowanceMs(['--diff',flag,value]),allowance);
  }
  assert.equal(settleAllowanceMs(['node','call','.','get_name']),0);
  assert.equal(settleAllowanceMs(['--ticks','0']),0);
});

test('game conditions add their deadline to the client wait budget', () => {
  assert.equal(settleAllowanceMs(['wait', 'HUD']), 5000);
  assert.equal(settleAllowanceMs(['wait', 'HUD', '--within', '0']), 0);
  assert.equal(settleAllowanceMs(['wait', 'HUD', '--within', '10', '--time', '0.5']), 10500);
  assert.equal(settleAllowanceMs(['wait', 'HUD', '--within', '1000']), 60000);
  assert.equal(settleAllowanceMs(['custom', '--within', '10']), 0);
});
