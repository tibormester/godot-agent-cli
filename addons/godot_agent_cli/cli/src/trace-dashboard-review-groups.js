const {allEntries} = require('./trace-archive');
const {esc,url,timeLabel} = require('./trace-dashboard-ui');
const {aliasFor} = require('./trace-alias');

const roles={propose:'Proposal experiment',check:'Independent check',reconcile:'Integration verification',judge:'Prediction judgment',investigate:'Investigation',acceptance:'Acceptance criteria'};
const harnesses={codex:'Codex',claude:'Claude Code',opencode:'OpenCode',pi:'Pi','project-runner':'Custom runner'};
const packetLink=id=>`<a href="${esc(url('/packet',{id}))}">${esc(aliasFor(id))}</a>`;
function evaluator(value) {
  if (!value || typeof value.harness!=='string') return '<span class="meta">Not recorded</span>';
  const observed=Array.isArray(value.observedModels) ? value.observedModels.filter(model=>typeof model==='string').join(', ') : '';
  return `${esc(harnesses[value.harness] || value.harness)}<span class="row-sub">${esc(observed || (typeof value.model==='string' && value.model) || 'Harness model default')} · ${esc(typeof value.reasoning==='string' && value.reasoning || 'Default reasoning')}</span>`;
}
function index(headers,states,packets) {
  const byId=new Map(packets.map(p=>[p.id,p])), groups=new Map(), referenced=new Set();
  const known=new Set([...headers,...states].map(f=>f.id));
  const add=(id,key,label,packetId,role,status)=>{
    if (!/^E-[a-f0-9-]{36}$/.test(packetId || '')) return;
    referenced.add(packetId);
    if (!groups.has(id)) groups.set(id,new Map());
    const finding=groups.get(id);
    if (!finding.has(key)) finding.set(key,{key,label,status,rows:new Map()});
    const group=finding.get(key);
    if (group.rows.has(packetId)) group.rows.get(packetId).roles.add(role);
    else group.rows.set(packetId,{packet:byId.get(packetId) || {id:packetId,missing:true},roles:new Set([role])});
  };
  for(const f of headers) for(const [i,packetId] of f.packetIds.entries()) add(f.id,'intake','Source evidence',packetId,i===0 ? 'Development intake' : 'Additional evidence');
  for(const state of states) {
    for(const attempt of state.attempts) {
      const key=attempt.number,label='Attempt '+attempt.number;
      for(const [field,role] of [['proposalExperiment',attempt.reconciliation ? roles.reconcile : roles.propose],['baselineExperiment','Baseline comparison'],['reviewExperiment',roles.check]]) {
        add(state.id,key,label,attempt[field]?.packetId,role,attempt.status);
      }
    }
    for(const decision of state.decisionHistory || []) if(decision.experiment?.packetId && !referenced.has(decision.experiment.packetId)) {
      const related=[...state.attempts].reverse().find(attempt=>attempt.proposedAt && attempt.proposedAt<=decision.at);
      add(state.id,related?.number || 'earlier',related ? 'Attempt '+related.number : 'Initial attempt',decision.experiment.packetId,
        decision.kind==='reconciliation-blocked' ? roles.reconcile : decision.kind==='decision' ? 'Experiment before deferral' : roles[decision.kind] || 'Review evidence',related?.status);
    }
  }
  // Retain failed/interrupted runs which produced evidence before a normal
  // proposal journal entry. Association comes from a host-owned job ID.
  for(const packet of packets) {
    if(referenced.has(packet.id)) continue;
    const match=/^(F-[a-f0-9-]{36})-\d+-(propose|check|reconcile|judge)(?:-|$)/.exec(packet.evolutionJob || '');
    if(match && known.has(match[1])) add(match[1],'other','Other runs',packet.id,roles[match[2]]);
  }
  return {groups,unassigned:packets.filter(p=>!referenced.has(p.id))};
}
function packetRows(rows) {
  return `<div class="table-scroll"><table class="data-table review-attempt-table"><thead><tr><th>Step</th><th>Evidence</th><th>Calls</th><th>Evaluator</th><th>Saved (UTC)</th></tr></thead><tbody>${[...rows.values()].sort((a,b)=>(a.packet.at || '').localeCompare(b.packet.at || '')).map(({packet,roles})=>
    `<tr><td>${esc([...roles].join(' / '))}</td><td>${packetLink(packet.id)}${packet.missing ? '<span class="row-sub error">Packet unavailable</span>' : ''}</td><td>${esc(packet.calls ?? '—')}</td><td>${evaluator(packet.execution)}</td><td>${packet.at ? timeLabel(packet.at) : '—'}</td></tr>`).join('')}</tbody></table></div>`;
}
function render(root,page,allHeaders,view,progress) {
  const packets=allEntries(root), {groups,unassigned}=index(allHeaders,view.findings || [],packets);
  const cards=page.items.map(f=>{
    const state=view.findings?.find(state=>state.id===f.id);
    const updated=[f.at,...(state?.decisionHistory || []).map(e=>e.at),...(state?.attempts || []).map(a=>a.landedAt)].filter(Boolean).sort().at(-1);
    const label=status=>({'awaiting-approval':'awaiting approval',watching:'delivered; monitoring',superseded:'superseded'}[status] || status);
    const attempts=[...(groups.get(f.id)?.values() || [])].sort((a,b)=>{
      const rank=key=>key==='intake' ? -2 : key==='earlier' ? -1 : typeof key==='number' ? key : Infinity;
      return rank(a.key)-rank(b.key);
    });
    const runs=attempts.filter(a=>a.key!=='intake').reduce((sum,a)=>sum+a.rows.size,0);
    return `<article class="review-finding-group"><div class="evolution-card-head"><h3><a href="${esc(url('/finding',{id:f.id}))}">${esc(f.claim)}</a></h3>${progress?.findingStatus(f.id) || ''}</div>
      <p class="meta">${runs} experiment ${runs===1 ? 'packet' : 'packets'} · Updated ${timeLabel(updated)} UTC</p>
      ${attempts.map(group=>`<details class="review-attempt"><summary>${esc(group.label)}${group.status ? ` · ${esc(label(group.status))}` : ''}<span class="meta"> · ${group.rows.size} ${group.rows.size===1 ? 'packet' : 'packets'}</span></summary>${packetRows(group.rows)}</details>`).join('')}
      <p><a href="${esc(url('/finding',{id:f.id})+'#evolution-decision')}">Open finding and decision history</a></p></article>`;
  }).join('');
  const other=unassigned.length ? `<details class="review-unassigned"><summary>Evidence without a finding · ${unassigned.length} packets</summary><p class="meta">Development intake and saved experiments that have not been linked to a finding.</p>
    <ul>${unassigned.slice(0,5).map(p=>`<li>${packetLink(p.id)} · ${esc(p.source)} · ${esc(p.calls)} calls</li>`).join('')}</ul><p><a href="/reviews?tab=packets">Browse all saved packets</a></p></details>` : '';
  return '<p class="meta">One group per finding. Expand an attempt to see its proposal experiments, independent checks and integration verification.</p>'+
    (cards || '<p class="empty">No findings recorded yet.</p>')+other;
}
module.exports={render,index,evaluator};
