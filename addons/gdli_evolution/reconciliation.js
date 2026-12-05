const path = require('node:path');
const repo = require('./git');
const lifecycle = require('./lifecycle');
const policy = require('./policy');
const acceptance = require('./acceptance');
const controls = require('./controls');
const {evaluate} = require('./evaluator');
const {preserve} = require('./experiments');
const review = require('../godot_agent_cli/cli/src/trace-review');
const {setCaptureParameters} = require('../godot_agent_cli/cli/src/trace-privacy');

const binding = attempt => ({baseRevision:attempt.baseRevision,candidateRevision:attempt.candidateRevision,
  policyHash:attempt.delivery.policyHash,acceptanceHash:attempt.delivery.acceptanceHash,evaluationHash:attempt.delivery.evaluationHash});

// The user's approval covers the pinned patch integrated by Git, never an
// agent-authored replacement. Verification runs before any finding transition.
async function reconcile(root, original, note, context, config) {
  const approved=original.attempts.at(-1), approvedScope=repo.candidateDiff(root,approved.baseRevision,approved.candidateRevision);
  const blocked=(reason,experiment) => controls.withDeliveryFence(root,context.generation,()=>{
    if (reason.length > 8000) reason=reason.slice(0,7999)+'…';
    const state=lifecycle.apply(root,original.id,original.revision,{kind:'reconciliation-blocked',note:reason,...(experiment && {experiment})});
    return {job:'reconciliation-blocked',findingId:original.id,reason,state};
  });
  if (!approved.acceptance) return blocked('Automatic integration needs a frozen acceptance contract. Review a newly checked proposal.');
  for (;;) {
    controls.assertActive(root,context.generation);
    const state=lifecycle.get(root,original.id);
    if (state.revision !== original.revision) throw new Error('The finding changed during integration. Reload its current proposal.');
    if (repo.branch(root) !== approved.branch) throw new Error('Switch to the proposal’s original project branch before approving.');
    if (repo.projectChanges(root)) throw new Error('The project has local changes. Commit or stash them before integrating this proposal.');
    const base=repo.head(root);
    if (!repo.isAncestor(root,approved.baseRevision,base)) throw new Error('The project history was rewritten. A new proposal needs review.');
    const current=policy.classify(root,approved.baseRevision,approved.candidateRevision,approved.acceptance.hash);
    current.evaluationHash=approved.evaluation?.hash || null;
    if (!policy.sameBinding(approved.delivery,current)) throw new Error('Delivery policy or evaluation changed. Review the current proposal.');
    const key=original.id+'-'+original.revision+'-reconcile-'+base;
    const work=repo.checkout(root,key,base);
    let baselineWork;
    try {
      const merged=repo.mergeCandidate(root,work,base,approved.candidateRevision,key);
      if (merged.conflicts) return blocked('Git could not merge this proposal automatically. Conflicting files: '+merged.conflicts.join(', '));
      if (merged.alreadyApplied) return blocked('The proposed file changes are already present on this branch. No additional change was delivered.');
      const candidate=merged.candidate;
      const scope=repo.candidateDiff(root,base,candidate);
      if (scope.some(file=>!approvedScope.some(old=>old.path===file.path && old.mode===file.mode))) {
        return blocked('The integration would expand the reviewed file scope. A new proposal needs review.');
      }
      baselineWork=repo.checkout(root,key+'-baseline',base);
      setCaptureParameters(work.cwd,true);
      setCaptureParameters(baselineWork.cwd,true);
      const output=await evaluate({stage:'reconcile',projectRoot:root,findingId:state.id,
        finding:review.finding(root,state.id),cwd:work.cwd,baselineCwd:baselineWork.cwd,
        baseRevision:base,candidateRevision:candidate,acceptance:approved.acceptance,
        prediction:approved.prediction,originalBaseRevision:approved.baseRevision,
        originalCandidateRevision:approved.candidateRevision,packet:{id:state.packetId},
        gdli:path.join(root,'addons/godot_agent_cli/cli/bin/gdli.js')},config.runner,
      path.join(root,'.gdli/evolution/jobs',key),{root,generation:context.generation,limits:config.limits,execution:config.execution});
      controls.assertActive(root,context.generation);
      const experiment=preserve(root,[baselineWork.cwd,work.cwd],key);
      if (output.verdict !== 'keep') return blocked('Integration verification did not recommend delivery: '+(output.note || output.verdict || 'no verdict'),experiment);
      if (typeof output.note !== 'string' || !output.note.trim() || output.note.length > 8000) return blocked('The integration reviewer did not provide a valid verification note.',experiment);
      if (repo.checkerChanges(work.cwd,candidate) || repo.checkerChanges(baselineWork.cwd,base)) {
        return blocked('The integration reviewer changed source or introduced unexpected test inputs. Delivery needs a new review.',experiment);
      }
      let evaluation;
      try {
        const events=experiment ? review.packetById(root,experiment.packetId).events : [];
        evaluation=acceptance.verify(approved.acceptance,output.evaluation,{baseRevision:base,candidateRevision:candidate,events});
        const ids=new Map(events.map(event=>[event.id,event]));
        // Human-approved process receipts may have no GDLI events. Authenticate
        // citations when supplied; their absence does not invalidate the run.
        for (const check of evaluation.checks) for (const [phase,revision] of [['baseline',base],['candidate',candidate]]) {
          if (!check[phase].evidenceIds.every(id=>{
            const event=ids.get(id);
            return event?.projectRevision===revision && event.reviewActivity===true && ['ok','error'].includes(event.outcome);
          })) throw new Error('Comparison citations must identify completed review calls from the tested revisions');
        }
      } catch (error) { return blocked('Integration verification is incomplete: '+error.message,experiment); }
      // Another approval or ordinary Git activity may have advanced the branch
      // while the agent ran. Prepare and verify again against that new head.
      if (repo.head(root) !== base) continue;
      return await controls.withDeliveryFence(root,context.generation,()=>{
        if (repo.branch(root)!==approved.branch || repo.head(root)!==base || repo.projectChanges(root)) throw new Error('The project changed during integration. Retry approval to verify its new state.');
        const latest=policy.classify(root,approved.baseRevision,approved.candidateRevision,approved.acceptance.hash);
        latest.evaluationHash=approved.evaluation?.hash || null;
        if (!policy.sameBinding(approved.delivery,latest)) throw new Error('Delivery policy changed during integration. Review the current proposal.');
        const delivery=policy.classify(root,base,candidate,approved.acceptance.hash);
        delivery.mode='approval';
        delivery.evaluationHash=null;
        let next=lifecycle.apply(root,state.id,state.revision,{kind:'reconciled-proposal',...binding(approved),
          newBaseRevision:base,newCandidateRevision:candidate,branch:approved.branch,delivery,
          note:'Git integrated the reviewed proposal onto the current branch; an independent agent verified the exact result.',reviewNote:note,
          ...(experiment && {experiment})});
        delivery.evaluationHash=evaluation.hash;
        next=lifecycle.apply(root,state.id,next.revision,{kind:'verdict',verdict:'keep',note:output.note,
          evaluation:output.evaluation,delivery,...(experiment && {experiment})});
        const attempt=next.attempts.at(-1);
        next=lifecycle.apply(root,state.id,next.revision,{kind:'approve',...binding(attempt),note});
        const landed=lifecycle.land(root,state.id,next.revision,()=>{
          if (repo.branch(root)!==approved.branch || repo.head(root)!==base || repo.projectChanges(root)) throw new Error('Project changed before delivery.');
          repo.git(root,'merge','--ff-only','--no-edit',candidate);
          return candidate;
        });
        return {job:'land',findingId:state.id,state:landed,reconciled:true,originalCandidate:approved.candidateRevision};
      });
    } finally {
      repo.release(root,work);
      if (baselineWork) repo.release(root,baselineWork);
    }
  }
}

module.exports={reconcile};
