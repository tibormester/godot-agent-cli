(() => {
  let busy = false;
  document.addEventListener('submit', async event => {
    const form = event.target.closest?.('form[data-evolution-action]');
    if (!form) return;
    event.preventDefault();
    if (busy || !form.reportValidity()) return;
    const action = event.submitter?.value;
    if (!['approve','reject'].includes(action)) return;
    const result = form.querySelector('[data-evolution-result]');
    const buttons = [...form.querySelectorAll('button')];
    busy = true;
    buttons.forEach(button => { button.disabled = true; });
    result.classList.remove('error');
    result.textContent = action === 'approve' ? 'Checking approval and delivery…' : 'Rejecting this candidate…';
    try {
      const token = document.querySelector('[data-terminal]')?.dataset.token;
      const response = await fetch('/evolution/action', {method:'POST',
        headers:{'Content-Type':'application/json', 'X-GDLI-Console':token || ''},
        body:JSON.stringify({action, id:form.dataset.id, revision:Number(form.dataset.revision),
          candidate:form.dataset.candidate, note:form.elements.namedItem('note').value})});
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Unable to update this proposal.');
      location.assign('/evolution');
    } catch (error) {
      result.classList.add('error');
      result.textContent = error.message + ' Reload the page before reviewing again.';
      buttons.forEach(button => { button.disabled = false; });
    } finally { busy = false; }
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
