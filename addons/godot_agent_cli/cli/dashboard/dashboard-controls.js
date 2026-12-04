(() => {
  const widths = new WeakMap();
  const commandSearches = new WeakMap();
  let openDate;

  function fitCommands(row) {
    const items = [...row.querySelectorAll('[data-command-count]')];
    const button = row.querySelector('[data-command-more]');
    const expanded = button.getAttribute('aria-expanded') === 'true';
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    const available = row.clientWidth;
    items.forEach(item => { item.hidden = false; });
    const sizes = items.map(item => item.getBoundingClientRect().width);
    const total = sizes.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, sizes.length - 1);
    button.hidden = total <= available + 0.1;
    row.toggleAttribute('data-expanded', expanded && !button.hidden);
    if (button.hidden) {
      button.setAttribute('aria-expanded', 'false');
      return;
    }
    if (expanded) {
      button.textContent = 'Show less';
      button.setAttribute('aria-label', 'Show fewer command totals');
      return;
    }
    let used = 0;
    let shown = 0;
    for (let i = 0; i < sizes.length - 1; i++) {
      used += sizes[i] + gap;
      button.textContent = '+' + (sizes.length - i - 1);
      if (used + button.getBoundingClientRect().width > available + 0.1) break;
      shown++;
    }
    const hidden = sizes.length - shown;
    for (const item of items.slice(shown)) item.hidden = true;
    button.textContent = '+' + hidden;
    button.setAttribute('aria-label', 'Show ' + hidden + ' more command totals');
  }

  // Observe the current view only. Filter refreshes replace the tally node.
  const observer = new ResizeObserver(entries => {
    for (const {target, contentRect} of entries) {
      if (widths.get(target) === contentRect.width) continue;
      widths.set(target, contentRect.width);
      fitCommands(target);
    }
  });

  function enhance(scope) {
    if (openDate && !openDate.isConnected) openDate = undefined;
    for (const token of scope.querySelectorAll('[data-command-hue]')) {
      const hue = Number(token.dataset.commandHue);
      if (Number.isInteger(hue) && hue >= 0 && hue < 360) token.style.setProperty('--command-hue', hue);
    }
    const row = scope.querySelector('[data-command-counts]');
    observer.disconnect();
    if (row) observer.observe(row);
    for (const control of scope.querySelectorAll('.command-filter-search, [data-command-toggle]')) control.hidden = false;
  }

  function closeDate() {
    if (!openDate) return;
    openDate.querySelector('[data-date-editor]').hidden = true;
    openDate.querySelector('[data-calendar-toggle]').setAttribute('aria-expanded', 'false');
    openDate = undefined;
  }

  const part = (editor, name) => editor.querySelector('[data-date-part="' + name + '"]');
  const validTimePart = (value, max) => /^\d{1,2}$/.test(value) && Number(value) <= max;

  function showDate(field) {
    closeDate();
    const form = field.closest('form');
    const text = field.querySelector('[data-date-text]');
    let stamp = field.dataset.fallback;
    try {
      const range = window.gdliTime.range(form.elements.from.value, form.elements.to.value);
      stamp = new Date(text.name === 'from' ? range.start : range.through).toISOString().slice(0, 16);
    } catch {}
    const [day, clock] = stamp.split('T');
    const [hour, minute] = clock.split(':');
    part(field, 'day').value = day;
    part(field, 'hour').value = hour;
    part(field, 'minute').value = minute;
    openDate = field;
    field.querySelector('[data-date-editor]').hidden = false;
    field.querySelector('[data-calendar-toggle]').setAttribute('aria-expanded', 'true');
    const calendar = part(field, 'day');
    calendar.focus();
    try { calendar.showPicker?.(); } catch { /* The date field retains its native calendar control. */ }
  }

  function dateChanged({target, type}) {
    if (!target.matches('[data-date-part]')) return;
    const field = target.closest('[data-date-time]');
    const day = part(field, 'day').value;
    const hour = part(field, 'hour').value;
    const minute = part(field, 'minute').value;
    if (!validTimePart(hour, 23) || !validTimePart(minute, 59)) return;
    if (!day && (target.dataset.datePart !== 'day' || type !== 'change')) return;
    const text = field.querySelector('[data-date-text]');
    const value = day ? day + 'T' + hour.padStart(2, '0') + ':' + minute.padStart(2, '0') : '';
    if (text.value === value) return;
    text.value = value;
    text.dispatchEvent(new Event('input', {bubbles:true}));
  }

  const commandPicker = '[data-call-filter-options="commands"]';
  const commandGroups = field => field.querySelectorAll('[data-command-group]');
  const commandToggles = field => field.querySelectorAll('[data-command-toggle]');

  function setCommandBranch(toggle, open) {
    toggle.setAttribute('aria-expanded', String(open));
    toggle.parentElement.nextElementSibling.hidden = !open;
  }

  function commandExpansion(field) {
    return {
      groups: new Map(Array.from(commandGroups(field), group => [group.dataset.commandGroup, group.open])),
      branches: new Map(Array.from(commandToggles(field), button => [button.dataset.commandToggle, button.getAttribute('aria-expanded') === 'true'])),
    };
  }

  function restoreCommandExpansion(field, state) {
    for (const group of commandGroups(field)) group.open = state.groups.get(group.dataset.commandGroup) ?? group.open;
    for (const toggle of commandToggles(field)) {
      if (state.branches.has(toggle.dataset.commandToggle)) setCommandBranch(toggle, state.branches.get(toggle.dataset.commandToggle));
    }
  }

  function matchCommandTree(list, terms, groupName) {
    let hasMatch = false;
    for (const item of list.children) {
      const row = item.firstElementChild;
      const children = row.nextElementSibling;
      const childMatch = children && matchCommandTree(children, terms, groupName);
      const name = groupName + ' ' + row.querySelector('input').value.toLowerCase();
      item.hidden = !(childMatch || terms.every(term => name.includes(term)));
      if (childMatch) setCommandBranch(row.querySelector('[data-command-toggle]'), true);
      hasMatch ||= !item.hidden;
    }
    return hasMatch;
  }

  function searchCommands(input) {
    const field = input.closest(commandPicker);
    const terms = input.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const previous = commandSearches.get(field);
    const empty = field.querySelector('[data-command-empty]');
    if (!terms.length) {
      if (!previous) return;
      for (const item of field.querySelectorAll('[data-command-group], .command-filter-tree li')) item.hidden = false;
      restoreCommandExpansion(field, previous);
      commandSearches.delete(field);
      empty.hidden = true;
      return;
    }
    if (!previous) commandSearches.set(field, commandExpansion(field));
    let found = false;
    for (const group of commandGroups(field)) {
      const title = group.querySelector('summary').textContent.toLowerCase();
      const matches = matchCommandTree(group.querySelector('ul'), terms, title);
      group.hidden = !matches;
      group.open = matches;
      found ||= matches;
    }
    empty.hidden = found;
  }

  function copyCommandPicker(previous, next) {
    restoreCommandExpansion(next, commandSearches.get(previous) || commandExpansion(previous));
    const input = next.querySelector('[data-command-search]');
    if (!input) return;
    input.value = previous.querySelector('[data-command-search]')?.value || '';
    searchCommands(input);
  }

  document.addEventListener('input', dateChanged);
  document.addEventListener('change', dateChanged);
  document.addEventListener('input', ({target}) => {
    if (target.matches('[data-command-search]')) searchCommands(target);
    if (!target.matches('input[data-command-parent]')) return;
    for (const child of target.closest('li').querySelectorAll('ul input[data-command-parent]')) {
      child.checked = target.checked;
    }
  });
  document.addEventListener('click', event => {
    const target = event.target;
    const branch = target.closest('[data-command-toggle]');
    if (branch) setCommandBranch(branch, branch.getAttribute('aria-expanded') === 'false');
    const more = target.closest('[data-command-more]');
    if (more) {
      more.setAttribute('aria-expanded', String(more.getAttribute('aria-expanded') === 'false'));
      fitCommands(more.closest('[data-command-counts]'));
    }
    const toggle = target.closest('[data-calendar-toggle]');
    if (toggle) {
      const field = toggle.closest('[data-date-time]');
      if (openDate === field) closeDate();
      else showDate(field);
    } else if (openDate && !openDate.contains(target)) closeDate();
    const advanced = document.querySelector('.advanced-filters[open]');
    if (advanced && !advanced.contains(target)) advanced.open = false;
  });
  document.addEventListener('keydown', event => {
    if (event.target.matches('[data-command-search]')) {
      if (event.key === 'Enter') event.preventDefault();
      if (event.key === 'Escape' && event.target.value) {
        event.preventDefault();
        event.target.value = '';
        searchCommands(event.target);
        return;
      }
    }
    if (event.key !== 'Escape') return;
    if (openDate?.contains(event.target)) {
      const toggle = openDate.querySelector('[data-calendar-toggle]');
      closeDate();
      toggle.focus();
    }
    const advanced = event.target.closest?.('.advanced-filters[open]');
    if (advanced) {
      advanced.open = false;
      advanced.querySelector('summary').focus();
    }
  });

  window.gdliControls = {enhance, copyCommandPicker};
})();
