(() => {
  const active = new Set();
  async function save(form,body,result,buttons) {
      result.classList.remove('error');
      result.textContent = 'Saving your decision…';
      try {
        const token = document.querySelector('[data-terminal]')?.dataset.token;
        const response = await fetch('/evolution/action', {method:'POST',
          headers:{'Content-Type':'application/json', 'X-GDLI-Console':token || ''},body:JSON.stringify(body)});
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Unable to update this proposal.');
        if (data.job === 'reconciliation-blocked') throw new Error(data.reason || 'Integration needs review.');
        result.textContent = data.request ? data.request.message + ' You can leave or refresh this page.' : data.job === 'land' ? 'Approved and delivered.' : data.reason || 'Proposal updated.';
        if (data.request) {
          form.dataset.requestId=data.request.id;
          const label=document.querySelector(`[data-evolution-approval-label="${body.id}"]`);
          if (label) label.textContent=body.action==='approve' ? 'Approval saved' : 'Rejection saved';
        }
      } catch (error) {
        result.classList.add('error');
        result.textContent = error.message + ' Reload to check whether your decision was saved before trying again.';
        buttons.forEach(button => { button.disabled = false; });
        delete form.dataset.pending;
      } finally { active.delete(form); }
  }
  document.addEventListener('submit', event => {
    const form = event.target.closest?.('form[data-evolution-action]');
    if (!form) return;
    event.preventDefault();
    if (form.dataset.pending || !form.reportValidity()) return;
    const action = event.submitter?.value;
    if (!['approve','reject'].includes(action)) return;
    const result = form.querySelector('[data-evolution-result]');
    const buttons = [...form.querySelectorAll('button')];
    form.dataset.pending = '1';
    buttons.forEach(button => { button.disabled = true; });
    result.classList.remove('error');
    active.add(form);
    void save(form,{action,id:form.dataset.id,revision:Number(form.dataset.revision),
      candidate:form.dataset.candidate,note:form.elements.namedItem('note').value},result,buttons);
  });
  window.addEventListener('beforeunload',event=>{
    if (active.size) {event.preventDefault();event.returnValue='';}
  });
})();

// ClipboardItem's promised Blob preserves Safari's click activation while the
// host builds fresh context. Other browsers can use writeText; a selectable
// fallback keeps the handoff available if clipboard access is unavailable.
(() => {
  document.addEventListener('click',async event=>{
    const button=event.target.closest?.('[data-copy-review-context]');
    if (!button || button.disabled) return;
    const controls=button.closest('[data-review-context-controls]');
    const status=controls.querySelector('[data-copy-review-status]');
    button.disabled=true;
    status.classList.remove('error');
    status.textContent='Preparing context…';
    controls.querySelector('[data-review-context-fallback]')?.remove();
    const pending=fetch(button.dataset.copyReviewContext).then(async response=>{
      if(!response.ok) throw new Error('Unable to load this review context. Reload its current finding.');
      return response.text();
    });
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem!=='undefined') {
        await navigator.clipboard.write([new ClipboardItem({'text/plain':pending.then(text=>new Blob([text],{type:'text/plain'}))})]);
      } else {
        const text=await pending;
        if(!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(text);
      }
      status.textContent='Copied. Paste into your preferred agent chat.';
    } catch {
      try {
        const text=await pending;
        const fallback=document.createElement('details');
        fallback.dataset.reviewContextFallback='';fallback.open=true;
        const summary=document.createElement('summary');summary.textContent='Copy context manually';
        const field=document.createElement('textarea');field.readOnly=true;field.rows=10;
        field.setAttribute('aria-label','Review context to copy');field.value=text;
        fallback.append(summary,field);controls.append(fallback);field.focus();field.select();
        status.textContent='Clipboard unavailable. The context is selected below; copy it with your keyboard.';
      } catch(error) {status.classList.add('error');status.textContent=error.message;}
    } finally {button.disabled=false;}
  });
})();

// Allowance forms are outside live regions so refreshes preserve unsaved edits.
(() => {
  document.addEventListener('change', event => {
    const toggle = event.target.closest?.('[data-unlimited]');
    const form = toggle?.closest('form[data-evolution-limits]');
    if (!form) return;
    const input = form.elements.namedItem(toggle.dataset.unlimited);
    input.disabled = toggle.checked;
    input.required = !toggle.checked;
  });
  document.addEventListener('submit', async event => {
    const form = event.target.closest?.('form[data-evolution-limits]');
    if (!form) return;
    event.preventDefault();
    if (form.dataset.saving || !form.reportValidity()) return;
    const limits = {};
    for (const input of form.querySelectorAll('input[data-scale]')) {
      const unlimited = form.querySelector(`[data-unlimited="${input.name}"]`).checked;
      limits[input.name] = unlimited ? null : Math.round(Number(input.value) * Number(input.dataset.scale));
    }
    const result = form.querySelector('[data-evolution-limits-result]');
    const controls = [...form.querySelectorAll('input,button')].map(input => [input,input.disabled]);
    form.dataset.saving = '1';
    controls.forEach(([input]) => { input.disabled = true; });
    result.classList.remove('error');
    result.textContent = 'Saving allowances…';
    try {
      const response = await fetch('/evolution/limits',{method:'POST',
        headers:{'Content-Type':'application/json','X-GDLI-Console':document.querySelector('[data-terminal]')?.dataset.token || ''},
        body:JSON.stringify({revision:form.dataset.revision,limits})});
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Unable to save evaluator allowances.');
      form.dataset.revision = data.revision;
      for (const settings of document.querySelectorAll('[data-evolution-evaluators]')) settings.dataset.revision=data.revision;
      result.textContent = 'Allowances saved. They apply to future evaluator launches.';
    } catch (error) {
      result.classList.add('error');
      result.textContent = error.message;
    } finally {
      delete form.dataset.saving;
      controls.forEach(([input,disabled]) => { input.disabled = disabled; });
    }
  });
})();

// Refresh status regions without replacing user-owned approval forms or filters.
(() => {
  let timer, request;
  const rendered = new WeakMap();
  function stop() { clearTimeout(timer); request?.abort(); request = undefined; }
  async function refresh() {
    if (document.hidden || !document.querySelector('[data-evolution-live]')) return;
    const address = location.href;
    const active = new AbortController();
    request = active;
    let expired = false;
    const timeout = setTimeout(() => { expired = true; active.abort(); }, 10000);
    try {
      const response = await fetch(address, {headers:{'X-GDLI-Evolution-Status':'1'}, signal:active.signal});
      if (!response.ok) throw new Error('Status unavailable');
      const data = await response.json();
      if (active.signal.aborted || address !== location.href) return;
      for (const notice of document.querySelectorAll('[data-evolution-notice]')) {
        const pending=data.proposals?.filter(item=>item.status==='awaiting-approval');
        if (!pending) continue;
        const saved=pending.filter(item=>data.requests?.some(request=>request.findingId===item.id && request.candidate===item.candidate && ['queued','verifying'].includes(request.status))).length;
        const count=pending.length-saved;
        notice.hidden=!pending.length;
        notice.querySelector('strong').textContent=count ? `${count} Evolution ${count===1 ? 'proposal needs' : 'proposals need'} approval.` : 'Your decisions are saved.';
        notice.querySelector('[data-evolution-notice-detail]').textContent=saved ? `${saved} queued or being verified.` : 'Review the changes before delivery.';
      }
      for (const form of document.querySelectorAll('form[data-evolution-action]')) {
        const current=data.proposals?.find(item=>item.id===form.dataset.id);
        if (current && (current.status!=='awaiting-approval' || current.candidate!==form.dataset.candidate || current.revision!==Number(form.dataset.revision))) {
          if (form.dataset.pending && !form.dataset.requestId) continue;
          const delivered=['watching','satisfied','target-met','suspected-regression','drifted'].includes(current.status);
          const message=delivered ? 'Approved and delivered. Reload to see updated history.' : current.status==='approved' ? 'Approval recorded; waiting for delivery.' : 'This proposal changed. Reload before reviewing it.';
          form.querySelectorAll('button').forEach(button=>{button.disabled=true;});
          form.querySelector('[data-evolution-result]').textContent=message;
          const label=document.querySelector(`[data-evolution-approval-label="${form.dataset.id}"]`);
          if(label) label.textContent=delivered ? 'Delivered' : 'Status updated';
          continue;
        }
        const saved=data.requests?.findLast(item=>item.findingId===form.dataset.id && item.candidate===form.dataset.candidate);
        if (!saved) continue;
        const busy=['queued','verifying','delivered','completed'].includes(saved.status);
        // A new decision may still be in flight. Never replace its feedback
        // with an older receipt from the same finding.
        if (form.dataset.pending && !form.dataset.requestId) continue;
        form.dataset.requestId=saved.id;
        form.querySelectorAll('button').forEach(button=>{button.disabled=busy;});
        const result=form.querySelector('[data-evolution-result]');
        result.classList.toggle('error',!busy);
        result.textContent=saved.message + (['queued','verifying'].includes(saved.status) ? ' You can leave or refresh this page.' : '');
        const label=document.querySelector(`[data-evolution-approval-label="${form.dataset.id}"]`);
        if (label) label.textContent=saved.status==='queued' ? 'Decision queued' : saved.status==='verifying' ? 'Verifying saved decision' : saved.message;
      }
      for (const element of document.querySelectorAll('[data-evolution-live]')) {
        const html = data.fragments?.[element.dataset.evolutionLive];
        if (typeof html !== 'string') continue;
        element.removeAttribute('data-evolution-stale');
        for (const status of element.querySelectorAll('[data-evolution-refresh-status]')) status.hidden = true;
        if (rendered.get(element) === html) continue;
        const expanded = new Set([...element.querySelectorAll('details[open]')].map(detail => detail.querySelector('summary')?.textContent));
        element.innerHTML = html;
        for (const detail of element.querySelectorAll('details')) if (expanded.has(detail.querySelector('summary')?.textContent)) detail.open = true;
        rendered.set(element, html);
      }
    } catch {
      if (active.signal.aborted && !expired) return;
      for (const element of document.querySelectorAll('[data-evolution-live]')) {
        element.setAttribute('data-evolution-stale', '');
        for (const status of element.querySelectorAll('[data-evolution-refresh-status]')) {
          status.hidden = false;
          status.textContent = 'Live status could not be refreshed. Showing the last received status; retrying…';
        }
      }
    } finally {
      clearTimeout(timeout);
      if (request === active) {
        request = undefined;
        if (!document.hidden) timer = setTimeout(refresh, 5000);
      }
    }
  }
  function restart() {
    stop();
    if (!document.hidden && document.querySelector('[data-evolution-live]')) timer = setTimeout(refresh, 5000);
  }
  document.addEventListener('gdli:navigation', restart);
  document.addEventListener('visibilitychange', restart);
  window.addEventListener('pagehide', stop);
  restart();
})();
