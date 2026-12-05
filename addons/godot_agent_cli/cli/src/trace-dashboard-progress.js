const {esc, url, timeLabel} = require('./trace-dashboard-ui');
const {duration, callCount} = require('./trace-report');
const {aliasFor} = require('./trace-alias');
const {summary, readProgress, stages} = require('./trace-evolution-progress');

function link(route, id, text = aliasFor(id)) {
  return `<a href="${esc(url(route, {id}))}">${esc(text)}</a>`;
}
const badge = (text, active = false) => `<span class="badge evolution-progress-badge${active ? ' is-active' : ''}">${esc(text)}</span>`;
const compactClaim = value => {
  const text = String(value || '').trim().replace(/\s+/g, ' ');
  if (text.length <= 150) return text;
  const cut = text.lastIndexOf(' ', 149);
  return text.slice(0, cut > 75 ? cut : 149) + '…';
};
const stamp = value => value && Number.isFinite(Date.parse(value)) ? timeLabel(value) + ' UTC' : 'Not recorded';

function createProgress(root, view) {
  const progress = view.progress || readProgress(root, view.findings);
  const current = summary(progress, view.installed);
  const fragments = {};
  function live(key, html, inline = false) {
    fragments[key] = html;
    const tag = inline ? 'span' : 'section';
    const error = inline ? '' : '<p class="meta error" data-evolution-refresh-status hidden></p>';
    fragments[key] += error;
    return `<${tag} data-evolution-live="${esc(key)}"${inline ? '' : ' class="panel evolution-progress" aria-label="Evolution progress"'}>${html}${error}</${tag}>`;
  }
  function finding(id) { return progress.findings.find(f => f.id === id); }
  function decisionLink(f) {
    if (!f?.decision) return '';
    const text = {deferred:'Why deferred?', rejected:'Why rejected?', merged:'Why merged?'}[f.status] || 'View decision';
    return `<a href="${esc(url('/finding', {id:f.id}) + '#evolution-decision')}">${text}</a>`;
  }
  function decisionEvidence(entry) {
    const packetId = entry.experiment?.packetId;
    const links = [];
    if (/^E-[a-f0-9-]{36}$/.test(packetId || '')) {
      links.push(link('/packet', packetId, 'Decision experiment'));
      for (const id of Array.isArray(entry.experiment.burstIds) ? entry.experiment.burstIds : []) {
        if (typeof id === 'string' && /^B-[a-f0-9]{12}$/.test(id))
          links.push(`<a href="${esc(url('/burst', {packet:packetId, id}))}">${esc(aliasFor(id))}</a>`);
      }
    }
    if (/^F-[a-f0-9-]{36}$/.test(entry.mergeInto || '')) links.push(link('/finding', entry.mergeInto, 'Merged into finding'));
    return links.length ? `<p class="meta">${links.join(' · ')}</p>` : '';
  }
  function decisionNote(f) {
    if (!f?.decision) return '';
    const entry = [...f.decisionHistory].reverse().find(e => e.kind === 'decision') || f.decision;
    return `<div class="evolution-decision"><h3>Recorded decision · ${esc(f.label)}</h3>
      ${entry.at ? `<p class="meta">${stamp(entry.at)}</p>` : ''}
      <p class="review-text">${esc(f.decision.note || 'No explanation was recorded for this decision.')}</p>
      ${decisionEvidence({...entry, mergeInto:f.mergeInto})}</div>`;
  }
  function decisionHistory(f) {
    if (!f?.decisionHistory.length) return '';
    const labels = {decision:'Decision', propose:'Proposal', 'reconciled-proposal':'Integrated proposal', 'reconciliation-blocked':'Integration needs review', verdict:'Independent check', approve:'Delivery approved',
      'reject-delivery':'Delivery rejected', reopen:'Reopened', correction:'Correction'};
    return `<details><summary>Evolution decision history · ${f.decisionHistory.length}</summary>
      <p class="meta">Recorded notes from Evolution’s journal, newest first.</p>
      ${[...f.decisionHistory].reverse().map(entry => `<article><h3>${esc(labels[entry.kind] || entry.kind)}${entry.disposition || entry.verdict ? ' · ' + esc(entry.disposition || entry.verdict) : ''}</h3>
        <p class="meta">${stamp(entry.at)}</p><p class="review-text">${esc(entry.note || 'No explanation was recorded.')}</p>${decisionEvidence(entry)}</article>`).join('')}
      </details>`;
  }
  function jobLinks(job) {
    return [job.findingId && link('/finding', job.findingId, finding(job.findingId)?.claim || aliasFor(job.findingId)), job.packetId && link('/packet', job.packetId, 'Evidence packet')].filter(Boolean).join(' · ');
  }
  function findingStatus(id) {
    const f = finding(id);
    return live('finding-badge:' + id, badge(f?.label || 'Not in Evolution', Boolean(f?.active)) + ' ' + decisionLink(f), true);
  }
  function packetStatus(packet) {
    const active = progress.active.find(job => job.packetId === packet.id && job.stage === 'investigate');
    const downstream = progress.active.find(job => job.packetId === packet.id && job.stage !== 'investigate');
    const retry = progress.retries.find(job => job.packetId === packet.id);
    const label = active ? stages.investigate : packet.finished ? 'Evidence reviewed' :
      retry ? retry.blocked ? 'Review needs attention' : 'Review waiting to retry' : 'Awaiting evidence review';
    return live('packet-badge:' + packet.id, badge(label + (downstream ? ' · ' + downstream.label : ''), Boolean(active || downstream)), true);
  }
  function overview() {
    const queued = progress.findings.filter(f => !f.active && ['open','proposed','approved'].includes(f.status)).length;
    const monitored = progress.findings.filter(f => ['watching','suspected-regression','satisfied','target-met'].includes(f.status)).length;
    const next = progress.cadence?.nextCheckAt;
    const active = progress.active[0];
    const pending=view.pending.filter(({state})=>!['queued','verifying'].includes(state.deliveryRequest?.status)).length;
    const saved=view.pending.length-pending;
    return live('overview', `<div class="section-head"><h2>Evolution</h2><a href="/evolution">View progress</a></div>
      <div class="evolution-current">${badge(current.label, Boolean(active))}${active ? `<span class="meta">Started ${stamp(active.at)}</span>` : ''}</div>
      <p>${esc(current.detail)}</p>${active && jobLinks(active) ? `<p>${jobLinks(active)}</p>` : ''}
      ${next && progress.listener.running && progress.enabled && !progress.control.paused ? `<p class="meta">Next check ${stamp(next)}</p>` : ''}
      <div class="evolution-totals"><span>${callCount(queued, 'queued finding')}</span><a href="/evolution#proposals">${callCount(pending, 'proposal')} awaiting approval${saved ? ` · ${saved} saved decisions in progress` : ''}</a><span>${callCount(monitored, 'change')} being monitored</span></div>
      <p class="meta evolution-refresh-note">Updates every 5 seconds while this page is visible.</p>`);
  }
  function details() {
    const cadence = progress.cadence || {};
    const budget = progress.budget;
    const facts = [
      ['Automatic work', !view.installed ? 'Not installed' : progress.control.paused ? 'Paused' : progress.enabled ? 'Enabled' : 'Disabled'],
      ['Background listener', progress.listener.running ? 'Running' : 'Stopped'],
      ['Last development activity', stamp(cadence.lastActivity?.at)],
      ['Next eligible check', cadence.nextCheckAt ? stamp(cadence.nextCheckAt) : progress.active.length || cadence.status === 'running' ? 'Recomputed after the current stage' : 'Waiting for activity'],
      ['Retry deadline', cadence.retryAt ? stamp(cadence.retryAt) : 'No retry scheduled'],
      ['Last completed check', progress.lastRun ? stamp(progress.lastRun.at) : 'No check recorded'],
    ];
    if (budget) facts.push(['Daily evaluator allowance', `${budget.usage.jobs} / ${budget.limits.maxJobsPerDay ?? 'Unlimited'} invocations · ${duration(budget.usage.runtimeMs)} / ${budget.limits.maxRuntimeMsPerDay === null ? 'Unlimited' : duration(budget.limits.maxRuntimeMsPerDay)} runtime used or reserved`]);
    if (progress.execution) facts.push(['Evaluator execution access', esc(progress.execution === 'danger-full-access' ? 'Full access for execution; evidence-only judging remains read-only' : progress.execution)]);
    const active = progress.active.map(job => `<li><strong>${esc(job.label)}</strong> · ${esc(duration(Math.max(0, Math.floor((Date.now() - Date.parse(job.at)) / 1000) * 1000)))} elapsed
      ${job.harness ? `<p class="meta">${esc(job.harness)} · ${esc(job.model || 'Harness model default')} · ${esc(job.reasoning || 'Default reasoning')}</p>` : ''}
      <p>${jobLinks(job) || 'This older execution record does not identify its packet or finding.'}</p></li>`).join('');
    const warnings = [...view.warnings, ...progress.warnings, ...progress.interrupted.map(job => job.stopping ? 'An evaluator has lost its current execution generation or controller.' : 'An interrupted evaluator receipt remains; it is not shown as running.')];
    const retry = progress.retries.map(job => `<li>${jobLinks(job) || esc(job.jobId)} · ${badge(job.blocked ? 'Needs attention' : 'Retry recorded')}
      ${job.reason ? `<p>${esc(job.reason)}</p>` : ''}${job.retryAt ? `<p class="meta">Retry after ${stamp(job.retryAt)}</p>` : ''}</li>`).join('');
    const queue = progress.findings.map(f => `<li${f.status === 'awaiting-approval' ? '' : ` id="${esc(f.id)}"`}><div>${link('/finding', f.id, compactClaim(f.claim) || aliasFor(f.id))} ${badge(f.label, Boolean(f.active))}</div>
      <p class="meta">${callCount(f.attempts, 'attempt')}${f.packetId ? ' · ' + link('/packet', f.packetId, 'Source evidence') : ''}${f.progress ? ` · ${esc(f.progress.samples || 0)} samples recorded; ${esc(f.progress.needed || 0)} more needed` : ''}</p>
      ${f.decision ? `<p>${decisionLink(f)}</p>` : f.decisionHistory.length ? `<p>${link('/finding', f.id, 'View decision history')}</p>` : ''}</li>`).join('');
    return live('details', `<div class="section-head"><h2>Current progress</h2>${badge(current.label, Boolean(progress.active.length))}</div><p>${esc(current.detail)}</p>
      ${active ? `<h3>Running now</h3><ul class="evolution-work-list">${active}</ul>` : ''}
      <details class="evolution-runtime-details"><summary>Schedule, listener and evaluator usage</summary>
      <dl class="evolution-facts">${facts.map(([name,value]) => `<div><dt>${esc(name)}</dt><dd>${value}</dd></div>`).join('')}</dl>
      ${progress.lastRun?.job ? `<p class="meta">Last result: ${esc(progress.lastRun.job)}${progress.lastRun.packetId ? ' · ' + link('/packet', progress.lastRun.packetId, 'Reviewed evidence') : ''}${Array.isArray(progress.lastRun.findings) ? ' · ' + callCount(progress.lastRun.findings.length, 'finding') : ''}${progress.lastRun.findingId ? ' · ' + link('/finding', progress.lastRun.findingId) : ''}</p>` : ''}
      ${progress.lastRun?.reason ? `<p class="notice">${esc(progress.lastRun.reason)}</p>` : ''}
      </details>
      ${progress.lastRun?.error ? `<p class="error">Last check failed: ${esc(progress.lastRun.error)}</p>` : ''}
      ${warnings.length ? `<ul class="evolution-warnings">${warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      ${retry ? `<h3>Retries and blocked work</h3><ul class="evolution-work-list">${retry}</ul>` : ''}
      <h3>Finding progress</h3>${queue ? `<ul class="evolution-work-list">${queue}</ul>` : '<p class="empty">No findings have entered Evolution yet.</p>'}
      <details><summary>How work progresses</summary><p>Review evidence → record findings → define acceptance checks → generate a proposal → independently check it → deliver or request your approval → monitor later development use.</p>
      <p>Automatic checks wait for one hour without ordinary development commands. The listener must be running. A manual check can run sooner.</p>
      <p><code>gdli-evolve status</code> inspects the worker; <code>start</code> or <code>resume</code> starts automatic work; <code>stop</code> pauses and cancels it.</p></details>
      <p class="meta evolution-refresh-note">Updates every 5 seconds while this page is visible.</p>`);
  }
  function findingDetail(id) {
    const f = finding(id);
    const status = f?.label || 'Not in Evolution';
    const notes = {
      proposed:'A candidate is waiting for its independent check.', approved:'The candidate is ready for delivery when its branch and clean baseline still match.',
      'awaiting-approval':'Review the exact proposal in Evolution before approving delivery.',
      watching:'The delivered change needs comparable development use before its prediction can be checked.',
      'suspected-regression':'A failed monitoring window needs another failed window before regression is confirmed.',
      satisfied:'The prediction was met. Later comparable use continues to be monitored.',
      'target-met':'The recorded target was met. Later comparable use continues to be monitored.',
      drifted:'The project revision changed. Explicit rebaselining is required for a new comparison.',
      escalated:'The candidate allowance is exhausted. Inspect the attempt history before reopening this finding.',
      deferred:'This finding is deferred; it is not queued for a proposal.',
      rejected:'This finding was rejected; no proposal is queued.', merged:'Another finding covers this issue.',
    };
    const note = !f ? 'This finding has not entered the Evolution workflow. A finished development packet can be picked up by the next check.' :
      f.active ? 'An evaluator is currently working on this finding.' : f.retry?.reason ||
      notes[f.status] || 'Its next step follows the project’s automatic schedule.';
    return live('finding-detail:' + id, `<div class="section-head"><h2>Evolution progress</h2>${badge(status, Boolean(f?.active))}</div><p>${esc(note)}</p>
      ${f?.integration ? `<p class="error">Integration needs attention: ${esc(f.integration.note)}</p>${decisionEvidence(f.integration)}` : ''}
      <div id="evolution-decision">${decisionNote(f)}${f && ['deferred','rejected','merged'].includes(f.status) && !f.decision ? '<p class="meta">No Evolution decision note is available. Check the trace revision history below for an earlier decision.</p>' : ''}${decisionHistory(f)}</div>
      ${f?.status === 'deferred' ? '<p class="meta">Deferred findings are not automatically retried. Reopening a finding records a new review cycle; it does not approve or deliver a patch.</p>' : ''}
      ${f?.active ? `<p class="meta">Started ${stamp(f.active.at)}${f.active.harness ? ` · ${esc(f.active.harness)} · ${esc(f.active.model || 'Harness model default')} · ${esc(f.active.reasoning || 'Default reasoning')}` : ''}</p>` : ''}
      ${f?.retry?.retryAt ? `<p class="meta">Retry after ${stamp(f.retry.retryAt)}</p>` : ''}
      ${f ? `<p class="meta">${callCount(f.attempts, 'attempt')}${f.progress ? ` · ${esc(f.progress.samples || 0)} samples; ${esc(f.progress.needed || 0)} more needed` : ''}</p>` : ''}
      <p><a href="/evolution#${esc(id)}">View Evolution details${f?.status === 'awaiting-approval' ? ' and proposal' : ''}</a></p>`);
  }
  function packetDetail(packet, relatedIds) {
    const active = progress.active.find(job => job.stage === 'investigate' && job.packetId === packet.id);
    const related = progress.findings.filter(f => f.packetId === packet.id || relatedIds.includes(f.id));
    const retry = progress.retries.find(job => job.packetId === packet.id);
    const label = active ? stages.investigate : packet.finished ? 'Evidence reviewed' : retry ? retry.blocked ? 'Review needs attention' : 'Review waiting to retry' : 'Awaiting evidence review';
    return live('packet-detail:' + packet.id, `<div class="section-head"><h2>Evolution progress</h2>${badge(label, Boolean(active))}</div>
      <p>${active ? 'The investigator is reviewing this frozen packet and looking for actionable findings.' : packet.finished ? 'Evidence review is complete. Related findings have their own proposal and verification progress below.' : 'This packet has not been marked reviewed. Its review can be manual or performed by Evolution.'}</p>
      ${active ? `<p class="meta">Started ${stamp(active.at)}</p>` : ''}${retry?.reason ? `<p class="notice">${esc(retry.reason)}</p>` : ''}
      ${related.length ? `<ul class="evolution-work-list">${related.map(f => `<li>${link('/finding', f.id, f.claim || aliasFor(f.id))} ${badge(f.label, Boolean(f.active))} ${decisionLink(f)}</li>`).join('')}</ul>` : '<p class="meta">No related findings have entered Evolution yet.</p>'}
      <p><a href="/evolution">View the project’s Evolution progress</a></p>`);
  }
  function reviewList(tab, html) {
    return live('review-list:' + tab, `<div class="section-head"><h2>${tab === 'packets' ? 'Evidence packets' : 'Findings'}</h2></div>${html}`);
  }
  return {fragments, overview, details, findingStatus, packetStatus, findingDetail, packetDetail, reviewList};
}

module.exports = {createProgress};
