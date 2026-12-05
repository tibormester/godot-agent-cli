(() => {
  let pending, scheduled;
  let displayedPath = location.pathname + location.search;
  const applied = new WeakMap();
  const commandPicker = '[data-call-filter-options="commands"]';
  const filterNames = new Set(['harness', 'outcome', 'from', 'to', 'includeReview', 'rows',
    'minDurationMs', 'maxDurationMs', 'target', 'command']);

  function updateUrl(href, mode, position, main) {
    if (mode === 'back') return;
    const previous = new URL(location.href);
    if (mode === 'filter') {
      history.replaceState({...history.state, gdliScroll:position}, '', href);
      return;
    }
    // Paging back to the first page can use the original grouping.
    const version = main.querySelector('input[name="version"]')?.value;
    if (previous.pathname === '/burst' && version) previous.searchParams.set('version', version);
    previous.searchParams.delete('refresh');
    history.replaceState({...history.state, gdliScroll:[scrollX, scrollY]}, '', previous);
    history.pushState({gdliScroll:position}, '', href);
  }

  function showStatus(form, message, busy = false, error = false) {
    const status = form.querySelector('[data-filter-status]');
    const text = status.querySelector('[data-filter-message]') || status;
    text.textContent = message;
    if (text !== status) text.classList.toggle('visually-hidden', !error && (!busy || form.dataset.filterDelay === '500'));
    form.toggleAttribute('data-waiting', busy);
  }

  function replaceResults(main, next, form, values) {
    const expanded = main.querySelector('[data-command-more][aria-expanded="true"]');
    if (expanded) next.querySelector('[data-command-more]')?.setAttribute('aria-expanded', 'true');
    main.querySelector('[data-filter-results]').replaceWith(next.querySelector('[data-filter-results]'));
    for (const selector of ['[data-filter-summary]', '[data-burst-actions]', '[data-burst-nav]', '[data-advanced-count]']) {
      main.querySelector(selector)?.replaceWith(next.querySelector(selector));
    }
    const field = form.querySelector(commandPicker);
    if (field && form.elements.namedItem('version')?.value !== next.querySelector('input[name="version"]')?.value) {
      const fresh = next.querySelector(commandPicker);
      window.gdliControls.copyCommandPicker(field, fresh);
      const focused = field.contains(document.activeElement) && document.activeElement;
      field.replaceWith(fresh);
      if (focused) {
        const replacement = [...fresh.querySelectorAll('[aria-label]')].find(control => control.getAttribute('aria-label') === focused.getAttribute('aria-label'));
        (replacement || fresh.querySelector('summary'))?.focus({preventScroll:true});
      }
    }
    for (const input of form.querySelectorAll('input[type="hidden"]')) {
      const fresh = next.querySelector('input[type="hidden"][name="' + input.name + '"]');
      if (fresh) input.value = fresh.value;
    }
    for (const name of ['from', 'to']) {
      const input = form.querySelector('input[type="text"][name="' + name + '"]');
      if (!input) continue;
      const fresh = next.querySelector('input[name="' + name + '"]');
      input.placeholder = fresh.placeholder;
      input.closest('[data-date-time]').dataset.fallback = fresh.closest('[data-date-time]').dataset.fallback;
    }
    window.gdliControls.enhance(main);
    applied.set(form, values);
    form.removeAttribute('data-dirty');
    showStatus(form, 'Logs updated.');
  }

  async function page(href, {mode = 'navigation', position = [0, 0], link, form, values} = {}) {
    pending?.abort();
    const request = new AbortController();
    pending = request;
    const main = document.getElementById('main');
    main.setAttribute('aria-busy', 'true');
    try {
      const response = await fetch(href, {signal:request.signal});
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      if (!response.ok) {
        const message = response.status === 400 && doc.querySelector('[data-dashboard-error]')?.textContent;
        throw new Error(message || 'Unable to retrieve logs. Try again.');
      }
      const next = doc.getElementById('main');
      if (!next) throw new Error('Incomplete page');
      if (request.signal.aborted) return;
      const address = new URL(href);
      address.searchParams.delete('refresh');
      updateUrl(address, mode, position, main);
      displayedPath = location.pathname + location.search;
      document.title = doc.title;
      if (form) {
        replaceResults(main, next, form, values);
        document.dispatchEvent(new Event('gdli:navigation'));
        // Version belongs to the retrieved grouping, even if it changed while the user waited.
        const version = form.elements.namedItem('version')?.value;
        if (version) {
          address.searchParams.set('version', version);
          history.replaceState(history.state, '', address);
          displayedPath = address.pathname + address.search;
        }
        return;
      }
      const pagerIndex = link ? [...main.querySelectorAll('.pager')].indexOf(link.closest('.pager')) : -1;
      const currentPicker = main.querySelector(commandPicker), nextPicker = next.querySelector(commandPicker);
      if (currentPicker && nextPicker && ['id', 'packet'].every(name =>
        currentPicker.form.elements.namedItem(name)?.value === nextPicker.form.elements.namedItem(name)?.value)) {
        window.gdliControls.copyCommandPicker(currentPicker, nextPicker);
      }
      main.replaceWith(next);
      document.dispatchEvent(new Event('gdli:navigation'));
      document.querySelector('.primary-nav').replaceWith(doc.querySelector('.primary-nav'));
      initializeFilters(next);
      window.gdliControls.enhance(next);
      const pager = next.querySelectorAll('.pager')[pagerIndex];
      const target = pager && [...pager.querySelectorAll('a[data-page]')].find(a => a.textContent.trim() === link.textContent.trim());
      (target || next).focus({preventScroll:true});
      const anchor = location.hash && document.getElementById(decodeURIComponent(location.hash.slice(1)));
      if (anchor) anchor.scrollIntoView();
      else scrollTo(...position);
    } catch (error) {
      if (request.signal.aborted) return;
      if (form) showStatus(form, error.message, false, true);
      else if (mode === 'back') location.reload();
      else location.assign(href);
    } finally {
      if (pending === request) { pending = undefined; main.removeAttribute('aria-busy'); }
    }
  }

  function formParams(form, filtersOnly = false) {
    const params = new URLSearchParams();
    const commands = form.querySelectorAll('input[data-command-parent]');
    for (const [key, value] of new FormData(form)) {
      if (key === 'command' && commands.length) continue;
      if (filtersOnly && !filterNames.has(key)) continue;
      const normalized = key === 'target' ? value : value.trim();
      if (normalized) params.append(key, normalized);
    }
    // Send only states that differ from the parent to keep URLs compact.
    const checked = new Map();
    for (const input of commands) {
      const inherited = checked.get(input.dataset.commandParent) ?? false;
      if (input.checked !== inherited) params.append(input.checked ? 'command' : 'excludeCommand', input.value);
      checked.set(input.value, input.checked);
    }
    return params;
  }

  function filterValues(form) {
    // Hidden burst version and IDs are routing state, separate from editable filters.
    return formParams(form, true).toString();
  }

  function preview(form, dirty) {
    if (form.dataset.filterDelay !== '2000') return;
    const data = new FormData(form);
    const range = window.gdliTime.range(data.get('from'), data.get('to'));
    const results = document.querySelector('[data-filter-results]');
    const table = results.querySelector('[data-burst-table]');
    if (!table) return; // Session lists are filtered by the server as whole chats.
    const rows = [...results.querySelectorAll('[data-burst-row]')];
    for (const row of rows) {
      const {harness, at, end, outcomes} = row.dataset;
      row.hidden = !(window.gdliTime.matches(Number(at), Number(end), range) &&
        (!data.get('harness') || data.get('harness') === harness) &&
        (!data.get('outcome') || outcomes.split(' ').includes(data.get('outcome'))) &&
        (!row.hasAttribute('data-review') || data.has('includeReview')));
    }
    const visible = rows.some(row => !row.hidden);
    table.hidden = !visible;
    const empty = results.querySelector('[data-burst-empty]');
    empty.hidden = visible;
    empty.textContent = dirty ? 'No loaded bursts match these filters.' : 'No bursts match this selection.';
    const pager = results.querySelector('.pager');
    if (pager) pager.hidden = dirty;
  }

  function filter(form, manual) {
    clearTimeout(scheduled);
    if (pending) {
      pending.abort();
      pending = undefined;
      document.getElementById('main').removeAttribute('aria-busy');
    }
    const values = filterValues(form);
    const dirty = values !== applied.get(form);
    form.toggleAttribute('data-dirty', dirty);
    try {
      const invalid = form.querySelector('input[type="number"]:invalid');
      if (invalid) throw new Error(invalid.validationMessage);
      preview(form, dirty);
    } catch (error) {
      showStatus(form, error.message, false, true);
      return;
    }
    if (!manual && !dirty) { showStatus(form, ''); return; }
    showStatus(form, manual ? 'Retrieving logs…' : 'Updating filters…', true);
    const retrieve = () => {
      const address = new URL(form.action);
      address.search = formParams(form);
      page(address, {mode:'filter', position:[scrollX, scrollY], form, values});
    };
    if (manual) retrieve();
    else scheduled = setTimeout(retrieve, Number(form.dataset.filterDelay));
  }

  function initializeFilters(scope) {
    for (const form of scope.querySelectorAll('form[data-filter-delay]')) applied.set(form, filterValues(form));
  }
  initializeFilters(document);
  window.gdliControls.enhance(document);
  document.addEventListener('input', event => {
    if (event.target.matches('[data-date-part], [data-command-search]')) return;
    const form = event.target.closest?.('form[data-filter-delay]');
    if (form) filter(form, false);
  });
  document.addEventListener('submit', event => {
    const form = event.target.closest?.('form[data-filter-delay]');
    if (!form) return;
    event.preventDefault();
    filter(form, true);
  });
  // Keep burst controls isolated in their own document while sizing the frame
  // to its content, including after filters, paging and disclosure changes.
  document.addEventListener('toggle', event => {
    const details = event.target;
    if (!details.matches?.('[data-inline-burst]') || !details.open) return;
    const frame = details.querySelector('iframe[data-burst-src]');
    if (frame.hasAttribute('src')) return;
    frame.hidden = false;
    frame.addEventListener('load', () => {
      frame.gdliResize?.disconnect();
      const doc = frame.contentDocument;
      const resize = () => {
        const main = doc?.getElementById('main');
        if (main) frame.style.height = Math.ceil(main.getBoundingClientRect().height + 24) + 'px';
      };
      if (doc?.body) {
        frame.gdliResize = new ResizeObserver(resize);
        frame.gdliResize.observe(doc.body);
        resize();
      }
    });
    frame.src = frame.dataset.burstSrc;
  }, true);
  document.addEventListener('click', event => {
    const collapse = event.target.closest?.('[data-conversation-collapse]');
    const expand = event.target.closest?.('[data-conversation-expand]');
    if (collapse || expand) {
      for (const group of document.querySelectorAll('[data-conversation-group]')) group.open = Boolean(expand);
      return;
    }
    const link = event.target.closest?.('a[href]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        link.target || link.hasAttribute('download') || link.origin !== location.origin || link.getAttribute('href').startsWith('#')) return;
    const path = link.pathname;
    if (!['/', '/session', '/sessions', '/burst', '/bursts', '/reviews', '/packet', '/finding', '/docs'].includes(path)) return;
    event.preventDefault();
    clearTimeout(scheduled);
    page(link.href, {position:link.matches('[data-page]') ? [scrollX, scrollY] : [0, 0], link});
  });
  window.addEventListener('popstate', event => {
    if (location.pathname + location.search === displayedPath) return;
    clearTimeout(scheduled);
    page(location.href, {mode:'back', position:event.state?.gdliScroll || [0, 0]});
  });
  window.addEventListener('pagehide', () => { clearTimeout(scheduled); pending?.abort(); });
})();
