const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const review = require('../addons/godot_agent_cli/cli/src/trace-review');
const {aliasFor} = require('../addons/godot_agent_cli/cli/src/trace-alias');
const {reviewPage} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-reviews');
const {createQueries} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-query');

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-dashboard-reviews-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');
  return root;
}
function call(threadId, source = 'development') {
  return {id: randomUUID(), at: new Date().toISOString(), durationMs: 1, harness: 'pi', source,
    threadId, target: 'game', verb: 'inspect', outcome: 'ok'};
}
function links(html) {
  return [...html.matchAll(/href="([^"]*)"/g)].map(m => new URL(m[1].replace(/&amp;/g, '&'), 'http://localhost'));
}

test('review lists page archive headers, and claim and revision citations retain distinct frozen packets', t => {
  const root = project(t);
  const queries = createQueries(root);
  const page = (route, q = {}) => reviewPage(root, route, q, queries).body;
  assert.match(page('/reviews'), /No findings/);
  assert.match(page('/reviews',{tab:'packets'}), /No evidence packets/);
  assert.match(page('/reviews', {tab: 'findings'}), /No findings/);
  const first = review.prepare(root, [call('pi:a'), call('pi:b')], {feature: '<Original issue>'});
  review.finish(root, first.id);
  const second = review.prepare(root, [call('pi:experiment', 'experiment')], {source: 'experiment'});
  const a = first.bursts[0].id, b = second.bursts[0].id;
  const saved = [{burstId: a, context: {harness: 'pi', summary: 'Saved in packet.', evidence: [
    {kind: 'commentary', text: '<actual evidence>', locator: 'line 4'}
  ]}}];
  const {id} = review.record(root, {packetId: first.id, burstIds: [a], claim: '<Original claim>'}, saved);
  review.record(root, {findingId: id, kind: 'experiment', note: '<Follow-up>', packetId: second.id, burstIds: [b]});
  review.record(root, {findingId: id, kind: 'decision', disposition:'accept', expectedRevision:1, note:'Check the change.'});
  review.record(root, {findingId: id, kind: 'guardrail', verdict: 'keep', expectedRevision:2, note: 'Retried and confirmed.'});
  review.record(root, {packetId: first.id, burstIds: [a], claim: 'Other finding.'});
  // There is no live archive. Every citation in this test must open a frozen packet.
  const packet = page('/packet', {id: aliasFor(first.id), rows: 1, offset: 1});
  assert.ok(packet.includes('&lt;Original issue&gt;') && packet.includes('Reviewed'));
  assert.ok(!packet.includes('<Original issue>'));
  assert.ok(links(packet).some(u => u.pathname === '/burst' && u.searchParams.get('packet') === first.id));
  assert.ok(links(packet).some(u => u.pathname === '/finding' && u.searchParams.get('id') === id));
  const detail = page('/finding', {id: aliasFor(id)});
  for (const escaped of ['&lt;Original claim&gt;', '&lt;actual evidence&gt;', '&lt;Follow-up&gt;', 'guardrail', 'keep']) assert.ok(detail.includes(escaped));
  for (const [packetId, burst] of [[first.id, a], [second.id, b]]) {
    assert.ok(links(detail).some(u => u.pathname === '/burst' && u.searchParams.get('packet') === packetId && u.searchParams.get('id') === burst));
  }
  assert.ok(page('/reviews', {tab: 'findings', packet: second.id}).includes('&lt;Original claim&gt;'));
  assert.ok(!page('/reviews', {tab: 'findings', packet: second.id}).includes('Other finding.'));

  const reads = [];
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (String(args[0]).includes(path.join('traces', 'reviews') + path.sep)) reads.push(args[0]);
    return original(...args);
  });
  for (const [tab, route] of [['packets', '/packet'], ['findings', '/finding']]) {
    const itemIds = [0, 1].map(offset => {
      const rendered = page('/reviews', {tab, rows: 1, offset});
      return [...new Set(links(rendered).filter(u => u.pathname === route).map(u => u.searchParams.get('id')))];
    });
    assert.equal(itemIds[0].length, 1);
    assert.equal(itemIds[1].length, 1);
    assert.notEqual(itemIds[0][0], itemIds[1][0]);
  }
  assert.deepEqual(reads, []);
});

test('review groups keep proposal and checker packets together without hiding legacy or unassigned evidence',t=>{
 const root=project(t), group=require('../addons/godot_agent_cli/cli/src/trace-dashboard-review-groups');
 const intake=review.prepare(root,[call('development')]);review.finish(root,intake.id);
 const finding=review.record(root,{packetId:intake.id,burstIds:[intake.bursts[0].id],claim:'Fix <a concrete problem>'});
 const experiment=()=>{const p=review.prepare(root,[call(randomUUID(),'experiment')],{source:'experiment'});review.finish(root,p.id);return p;};
 const proposal=experiment(),check=experiment(),old=experiment(),unassigned=experiment();
 const view={findings:[{id:finding.id,attempts:[{number:1,status:'awaiting-approval',proposalExperiment:{packetId:proposal.id},reviewExperiment:{packetId:check.id}}],decisionHistory:[{kind:'decision',experiment:{packetId:old.id}}]}]};
 const page=review.findingPage(root,{}),html=group.render(root,page,page.items,view);
 assert.match(html,/Attempt 1/);assert.equal((html.match(/<summary>Attempt 1/g)||[]).length,1);
 for(const id of [proposal.id,check.id,old.id,unassigned.id])assert.ok(html.includes('/packet?id='+id));
 assert.match(html,/Proposal experiment/);assert.match(html,/Independent check/);assert.match(html,/Initial attempt/);assert.match(html,/Evidence without a finding/);
 assert.match(html,/Fix &lt;a concrete problem&gt;/);assert.doesNotMatch(html,/<a concrete problem>/);
 assert.match(group.evaluator({harness:'claude',model:'<model>',reasoning:'high'}),/&lt;model&gt;/);
});
