(() => {
  const reviews = new WeakMap();
  const formSelector = 'form[data-benchmark-action]';
  const headers = () => ({'X-GDLI-Console':document.querySelector('[data-terminal]')?.dataset.token || ''});

  function setMessage(form, text, error = false) {
    const message = form.querySelector('[data-benchmark-message]');
    message.textContent = text;
    message.classList.toggle('error', error);
  }

  function named(form, name) { return form.elements.namedItem(name); }
  function value(form, name) { return named(form, name).value.trim(); }

  function jsonField(form, name, label, isValid) {
    let result;
    try { result = JSON.parse(value(form, name)); }
    catch { throw new Error(`${label} must be valid JSON.`); }
    if (!isValid(result)) throw new Error(`Check the format of ${label.toLowerCase()}.`);
    return result;
  }

  function stringArray(values) { return Array.isArray(values) && values.every(value => typeof value === 'string'); }

  function caseValues(form) {
    const kind = value(form, 'kind');
    const args = jsonField(form, 'args', 'Grader arguments', stringArray);
    const grader = {kind, args, exitCode:Number(value(form, 'exitCode'))};
    if (kind === 'node') {
      grader.path = value(form, 'graderPath');
      const ref = value(form, 'graderRef');
      if (ref) grader.ref = ref;
    } else {
      grader.assertions = jsonField(form, 'assertions', 'JSON response assertions', Array.isArray);
    }
    const prompts = jsonField(form, 'prompts', 'Named prompt variants', input => input && typeof input === 'object' && !Array.isArray(input));
    const repairPaths = jsonField(form, 'repairPaths', 'Repair paths', stringArray);
    const prompt = named(form,'prompt').value;
    return {id:value(form,'id'), title:value(form,'title'), projectRef:value(form,'projectRef'), grader, prompts, repairPaths,
      ...optional(form, 'fixedRef', 'evidence'), ...(prompt.trim() ? {prompt} : {})};
  }

  function optional(form, ...names) {
    return Object.fromEntries(names.filter(name => value(form, name)).map(name => [name, value(form, name)]));
  }

  function sideValues(form, side, mode) {
    const tool = named(form, mode === 'compare' ? `${side}CompareTool` : `${side}Tool`);
    const toolRef = tool.disabled ? undefined : tool.value.trim() || undefined;
    if (mode === 'compare') return {toolRef, projectRef:value(form, `${side}Project`) || undefined};
    if (mode === 'agent') return {toolRef, prompt:value(form, `${side}Prompt`) || undefined};
  }

  function runValues(form) {
    const mode = value(form, 'mode');
    const request = {caseId:value(form, 'caseId'), mode, baseline:sideValues(form,'baseline',mode), candidate:sideValues(form,'candidate',mode),
      ...optional(form, 'godot')};
    if (mode === 'agent') Object.assign(request, optional(form, 'model', 'reasoning'));
    const attempts = value(form,'attempts'), timeout = value(form,'timeout');
    if (mode !== 'verify' && attempts) request.attempts = Number(attempts);
    if (timeout) request.timeout = Number(timeout);
    return request;
  }

  function updatePromptOptions(form, names) {
    for (const side of ['baseline', 'candidate']) {
      const field = named(form, `${side}Prompt`);
      const previous = field.value;
      if (field.options.length === names.length + 1 && names.every((name, index) => name === field.options[index + 1].value)) continue;
      field.replaceChildren(new Option('Case prompt', ''), ...names.map(name => new Option(name, name)));
      field.value = names.includes(previous) ? previous : '';
    }
  }

  function refreshRunForm(form) {
    const caseId = value(form, 'caseId');
    const entries = JSON.parse(form.dataset.benchmarkCases);
    const selected = Object.hasOwn(entries, caseId) ? entries[caseId] : {};
    const modeField = named(form,'mode');
    modeField.options[0].disabled = !selected.fixedRef;
    if (modeField.value === 'verify' && !selected.fixedRef) modeField.value = 'compare';
    const mode = modeField.value;
    for (const group of form.querySelectorAll('[data-benchmark-modes]')) group.hidden = !group.dataset.benchmarkModes.split(' ').includes(mode);
    for (const group of form.querySelectorAll('[data-benchmark-tool-ref]')) group.hidden = mode !== 'compare' || selected.grader !== 'gdli';
    for (const control of form.querySelectorAll('input,select')) control.disabled = Boolean(control.closest(':is([data-benchmark-modes], [data-benchmark-tool-ref])[hidden]'));
    updatePromptOptions(form, selected.prompts || []);
    const note = form.querySelector('[data-benchmark-mode-note]');
    note.textContent = mode === 'verify' ? 'Run the grader on the recorded broken and fixed revisions using zero model calls.' : mode === 'compare' ?
      'Run the same grader on both project revisions using zero model calls.' : 'Start both agents from the same case revision and vary the GDLI build or prompt.';
  }

  function refreshCaseForm(form) {
    const kind = value(form, 'kind');
    for (const group of form.querySelectorAll('[data-benchmark-grader]')) {
      group.hidden = group.dataset.benchmarkGrader !== kind;
      for (const control of group.querySelectorAll('input,textarea')) {
        control.disabled = group.hidden;
        if (control.hasAttribute('data-required')) control.required = !group.hidden;
      }
    }
  }

  function refreshForm(form) {
    if (form.dataset.benchmarkAction === 'preview') refreshRunForm(form);
    if (form.dataset.benchmarkAction === 'save-case') refreshCaseForm(form);
  }

  function clearReview(form) {
    if (!reviews.delete(form)) return;
    form.querySelector('[data-benchmark-preview]').hidden = true;
    setMessage(form, 'Inputs changed. Review the run again before submitting.');
  }

  function textElement(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }

  function showReview(form, {plan, fingerprint}, request) {
    const section = form.querySelector('[data-benchmark-preview]');
    const body = section.querySelector('[data-benchmark-preview-body]');
    const count = 2 * (plan.attempts ?? request.attempts ?? 1);
    const calls = plan.mode === 'agent' ? `${count} planned model calls` : 'Zero model calls';
    const definition = plan.case || {};
    const grader = plan.grader || definition.grader || {};
    const model = plan.mode === 'agent' ? ` · ${plan.model || request.model || 'Benchmark model default'} · ${plan.reasoning || request.reasoning || 'Default reasoning'}` : '';
    body.replaceChildren(textElement('p', `${definition.title || request.caseId} · ${calls}${model}`));
    if (grader.kind) body.append(textElement('p', `Grader ${grader.kind === 'node' ? grader.path || 'Node script' : 'GDLI'} ${(grader.args || []).join(' ')}`));
    for (const [key, label] of [['baseline','Baseline'],['candidate','Candidate']]) {
      const side = plan[key] || {};
      const project = side.projectRevision || side.projectSha || side.projectRef;
      const tool = side.toolRevision || side.toolSha || side.toolRef;
      const showTool = plan.mode === 'agent' || grader.kind === 'gdli';
      const prompt = side.promptName ? ` · Prompt ${side.promptName}` : '';
      body.append(textElement('p', `${label} · ${project || 'Case project'}${showTool ? ` · GDLI ${tool || 'installed'}` : ''}${prompt}`));
    }
    const details = document.createElement('details');
    details.append(textElement('summary', 'View resolved prompts, grader, and settings'), textElement('pre', JSON.stringify(plan, null, 2)));
    body.append(details);
    reviews.set(form, {request, fingerprint});
    section.hidden = false;
    section.querySelector('button').focus();
  }

  async function post(body) {
    const response = await fetch('/benchmarks/action', {method:'POST', headers:{'Content-Type':'application/json', ...headers()}, body:JSON.stringify(body)});
    const output = await response.json();
    if (!response.ok) throw new Error(output.error || 'Unable to update this benchmark.');
    return output;
  }

  document.addEventListener('input', event => {
    const form = event.target.closest?.(formSelector);
    if (form && form.dataset.benchmarkAction === 'preview') clearReview(form);
  });
  document.addEventListener('change', event => {
    const form = event.target.closest?.(formSelector);
    if (!form) return;
    if (form.dataset.benchmarkAction === 'preview') clearReview(form);
    refreshForm(form);
  });

  document.addEventListener('submit', async event => {
    const form = event.target.closest?.(formSelector);
    if (!form) return;
    event.preventDefault();
    if (form.dataset.saving || !form.reportValidity()) return;
    const action = event.submitter?.value === 'submit' ? 'submit' : form.dataset.benchmarkAction;
    const controls = [...form.querySelectorAll('button,input,select,textarea')].map(control => [control, control.disabled]);
    try {
      let body = {action};
      let request;
      if (action === 'save-case') body.case = caseValues(form);
      if (action === 'preview') body.request = request = runValues(form);
      if (action === 'cancel') body.id = form.dataset.id;
      if (action === 'submit') {
        const reviewed = reviews.get(form);
        if (!reviewed) throw new Error('Review the run before submitting.');
        body.request = {...reviewed.request, expectedFingerprint:reviewed.fingerprint};
      }
      form.dataset.saving = '1';
      for (const [control] of controls) control.disabled = true;
      setMessage(form, {preview:'Resolving revisions…', 'save-case':'Saving case…', submit:'Submitting run…', cancel:'Cancelling run…'}[action]);
      const result = await post(body);
      if (action === 'save-case') return location.assign(`/benchmarks/cases?id=${encodeURIComponent(result.id || body.case.id)}&saved=1`);
      if (action === 'submit' || action === 'cancel') return location.assign(`/benchmarks/run?id=${encodeURIComponent(result.id)}`);
      setMessage(form, '');
      showReview(form, result, request);
    } catch (error) {
      if (action === 'submit') clearReview(form);
      setMessage(form, error.message, true);
    } finally {
      delete form.dataset.saving;
      for (const [control, disabled] of controls) control.disabled = disabled;
      if (action === 'preview' && reviews.has(form)) form.querySelector('[data-benchmark-preview] button').focus();
    }
  });

  document.addEventListener('toggle', async event => {
    const details = event.target;
    if (!details.matches?.('[data-benchmark-artifact][open]') || details.dataset.loaded) return;
    details.dataset.loaded = '1';
    const output = details.querySelector('[data-benchmark-artifact-body]');
    output.textContent = 'Loading evidence…';
    try {
      const response = await fetch(details.dataset.benchmarkArtifact, {headers:headers()});
      if (!response.ok) throw new Error('Unable to load this artifact.');
      output.textContent = await response.text() || 'The artifact is empty.';
    } catch (error) {
      delete details.dataset.loaded;
      output.textContent = error.message;
    }
  }, true);

  function refreshAttempts(live, fresh) {
    const current = live.querySelector('[data-benchmark-attempts]');
    const updated = fresh.querySelector('[data-benchmark-attempts]');
    const rows = current.querySelector('tbody');
    const nextRows = updated.querySelector('tbody');
    if (rows && nextRows) {
      for (const row of [...nextRows.rows].slice(rows.rows.length)) rows.append(row);
    } else if (nextRows || current.textContent !== updated.textContent) current.replaceWith(updated);
  }

  async function pollRun() {
    const live = document.querySelector('[data-benchmark-running]');
    if (!live || document.hidden || live.querySelector('[data-saving]')) return;
    try {
      const response = await fetch(location.pathname + location.search);
      if (!response.ok || !live.isConnected || live.querySelector('[data-saving]')) return;
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      const fresh = doc.querySelector('[data-benchmark-live]');
      if (!fresh || fresh.dataset.benchmarkLive !== live.dataset.benchmarkLive) return;
      const currentStatus = live.querySelector('[data-benchmark-run-status]');
      const freshStatus = fresh.querySelector('[data-benchmark-run-status]');
      if (currentStatus.innerHTML !== freshStatus.innerHTML) currentStatus.replaceWith(freshStatus);
      const currentComparison = live.querySelector('[data-benchmark-comparison] tbody');
      const freshComparison = fresh.querySelector('[data-benchmark-comparison] tbody');
      if (currentComparison.innerHTML !== freshComparison.innerHTML) currentComparison.replaceWith(freshComparison);
      live.toggleAttribute('data-benchmark-running', fresh.hasAttribute('data-benchmark-running'));
      refreshAttempts(live, fresh);
    } catch { /* Keep the last saved snapshot visible while the server is unavailable. */ }
  }

  let timer;
  function initialize() {
    document.querySelectorAll(formSelector).forEach(refreshForm);
    clearInterval(timer);
    if (document.querySelector('[data-benchmark-running]')) timer = setInterval(() => {
      if (document.querySelector('[data-benchmark-running]')) void pollRun();
      else clearInterval(timer);
    }, 3000);
  }
  document.addEventListener('gdli:navigation', initialize);
  initialize();
})();
