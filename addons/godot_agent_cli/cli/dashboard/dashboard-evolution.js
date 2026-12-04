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
