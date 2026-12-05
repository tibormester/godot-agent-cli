(() => {
  const queue = [];
  let busy = false, failed = false;
  async function drain() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const {form,body,result,buttons} = queue.shift();
      result.classList.remove('error');
      result.textContent = body.action === 'approve' ? 'Checking delivery. If the branch advanced, Git will merge in isolation and an agent will verify the result. This can take a few minutes…' : 'Rejecting this candidate…';
      try {
        const token = document.querySelector('[data-terminal]')?.dataset.token;
        const response = await fetch('/evolution/action', {method:'POST',
          headers:{'Content-Type':'application/json', 'X-GDLI-Console':token || ''},body:JSON.stringify(body)});
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Unable to update this proposal.');
        if (data.job === 'reconciliation-blocked') throw new Error(data.reason || 'Integration needs review.');
        result.textContent = data.job === 'land' ? 'Approved and delivered.' : data.reason || 'Proposal updated.';
      } catch (error) {
        failed = true;
        result.classList.add('error');
        result.textContent = error.message + ' Reload this proposal before reviewing again.';
        buttons.forEach(button => { button.disabled = false; });
        delete form.dataset.pending;
      }
    }
    busy = false;
    if (!failed) location.assign('/evolution');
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
    if (!busy && !queue.length) failed = false;
    form.dataset.pending = '1';
    buttons.forEach(button => { button.disabled = true; });
    result.classList.remove('error');
    result.textContent = busy ? 'Queued after the current proposal finishes verification.' : 'Preparing approval…';
    queue.push({form,result,buttons,body:{action,id:form.dataset.id,revision:Number(form.dataset.revision),
      candidate:form.dataset.candidate,note:form.elements.namedItem('note').value}});
    void drain();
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
