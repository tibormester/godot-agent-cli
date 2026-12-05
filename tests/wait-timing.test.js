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
