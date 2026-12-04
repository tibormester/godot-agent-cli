(() => {
  const panel = document.querySelector('[data-terminal]');
  if (!panel) return;
  const toggle = panel.querySelector('[data-terminal-toggle]');
  const log = panel.querySelector('[data-terminal-log]');
  const output = log.querySelector('pre');
  const drawer = panel.querySelector('.terminal-body');
  const input = panel.querySelector('input[name="command"]');
  const prompt = panel.querySelector('[data-prompt]').textContent;
  const headers = {'X-GDLI-Console':panel.dataset.token};
  const key = 'gdli-terminal:' + panel.dataset.session;
  let open = false, transport, lastId = 0, history = [], historyIndex, backlog = 0, sending = false;

  function save() {
    try { sessionStorage.setItem(key, JSON.stringify({open, history, draft:input.value})); } catch {}
  }

  function append(kind, text) {
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
    const span = document.createElement('span');
    span.className = 'terminal-' + kind;
    const plain = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
    span.textContent = kind === 'input' ? prompt + ' ' + plain : plain;
    output.append(span);
    backlog += span.textContent.length;
    while (backlog > 512000 && output.childElementCount > 1) {
      backlog -= output.firstElementChild.textContent.length;
      output.firstElementChild.remove();
    }
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  async function read(transport) {
    const response = await fetch('/console?after=' + lastId, {headers, signal:transport.signal});
    if (!response.ok) throw new Error((await response.json()).error || 'Terminal unavailable.');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '';
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        const lines = (rest + value).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          const event = JSON.parse(line);
          append(event.kind, event.text);
          lastId = event.id;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  function connect() {
    if (transport || !open) return;
    const stream = new AbortController();
    transport = stream;
    read(stream).catch(error => { if (!stream.signal.aborted) append('notice', error.message + '\n'); }).finally(() => {
      if (transport !== stream) return;
      transport = undefined;
      setTimeout(connect, 1250);
    });
  }

  function disconnect() {
    transport?.abort();
    transport = undefined;
  }

  function expand(value, focus = false) {
    open = value;
    drawer.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Close terminal' : 'Open terminal');
    toggle.title = toggle.getAttribute('aria-label');
    panel.classList.toggle('is-open', open);
    if (open) {
      connect();
      log.scrollTop = log.scrollHeight;
      if (focus) input.focus();
    } else disconnect();
    save();
  }

  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (saved) {
      history = saved.history || [];
      input.value = saved.draft || '';
      expand(saved.open === true);
    }
  } catch {}
  toggle.addEventListener('click', () => expand(!open, true));
  input.addEventListener('input', () => { historyIndex = undefined; save(); });
  input.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key) || !history.length) return;
    event.preventDefault();
    historyIndex = Math.max(0, Math.min(history.length, (historyIndex ?? history.length) + (event.key === 'ArrowUp' ? -1 : 1)));
    input.value = history[historyIndex] || '';
  });
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && open) {
      expand(false);
      toggle.focus();
    }
  });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', connect);
  document.addEventListener('submit', async event => {
    const form = event.target.closest?.('form[data-console-command]');
    if (!form) return;
    event.preventDefault();
    if (sending) return;
    const field = form.elements.namedItem('command');
    const command = field.value;
    if (!command.trim()) { field.focus(); return; }
    if (form.hasAttribute('data-command-template') && /(?:^|\s)<[\w-]+>(?=\s|$)/.test(command)) {
      field.setCustomValidity('Replace the placeholders before running the command.');
      field.reportValidity();
      field.addEventListener('input', () => field.setCustomValidity(''), {once:true});
      return;
    }
    expand(true, field !== input);
    sending = true;
    if (field === input) {
      input.value = '';
      historyIndex = undefined;
    }
    try {
      const response = await fetch('/console', {method:'POST', headers:{...headers, 'Content-Type':'application/json'},
        body:JSON.stringify({command})});
      if (!response.ok) throw new Error((await response.json()).error);
      history.push(command);
      history = history.slice(-100);
      save();
    } catch (error) {
      append('notice', error.message + '\n');
      if (field === input && !field.value) field.value = command;
    } finally {
      sending = false;
    }
  });
})();
