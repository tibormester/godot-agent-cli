const {esc, url} = require('./trace-dashboard-ui');

function docsLink(params, label, current) {
  return `<a href="${esc(url('/docs', params))}"${current ? ' aria-current="page"' : ''}>${esc(label)}</a>`;
}

function commandDetails(command) {
  return `<details class="command-guide"><summary>
    <code>${esc(command.name)}</code><span>${esc(command.description)}</span><span class="badge">${esc(command.target || 'local')}</span>
    </summary><div class="command-guide-body"><pre>${esc(command.help)}</pre>
    ${command.disabled ? '<p class="meta">This module is disabled in the project.</p>' :
    `<form class="command-example" data-console-command${command.needsArguments ? ' data-command-template' : ''}>
      <label><span class="visually-hidden">Command to run</span><input name="command" value="${esc(command.example)}" maxlength="16384" autocomplete="off" spellcheck="false"></label>
      <button type="submit" class="button primary">Run</button></form>
      ${command.needsArguments ? '<p class="meta">Replace the placeholders before running the command.</p>' : ''}`}
    </div></details>`;
}

async function documentationPage(docs, q) {
  if (q.doc && q.group) throw Object.assign(new Error('Choose a guide or a command category.'), {statusCode:400});
  const nav = `<nav class="tabs documentation-tabs" aria-label="Documentation type">
    ${docsLink({}, 'Guides', !q.group)}${docsLink({group:'cli'}, 'Command reference', Boolean(q.group))}
  </nav>`;
  let body = `<div class="page-head compact-head"><h1>Documentation</h1>${q.group ?
    `<a class="button secondary" href="${esc(url('/docs', {group:q.group, refresh:1}))}">Reload command reference</a>` : ''}</div>${nav}`;

  if (!q.group) {
    const guide = docs.document(q.doc || 'quickstart');
    if (!guide) throw Object.assign(new Error('Unknown documentation page.'), {statusCode:404});
    const documents = docs.documents.map(doc => docsLink({doc:doc.id}, doc.title, doc.id === guide.id)).join('');
    const toc = (guide.toc || []).map(section => `<a href="#${esc(section.id)}">${esc(section.label)}</a>`).join('');
    body += `<div class="documentation-grid"><aside><nav class="documentation-nav" aria-label="Guides">${documents}</nav>
      ${toc ? `<nav class="documentation-nav guide-toc" aria-label="On this page">${toc}</nav>` : ''}</aside>
      <article class="panel guide">${guide.html}</article></div>`;
    return {title:guide.title, body};
  }

  const {groups, universalFlags, discoveryWarning} = await docs.catalog({refresh:q.refresh});
  const group = groups.find(g => g.id === q.group);
  if (!group) throw Object.assign(new Error('Unknown command category.'), {statusCode:404});
  body += `<nav class="tabs category-tabs" aria-label="Command categories">${groups.map(g =>
    docsLink({group:g.id}, g.title, g.id === group.id)).join('')}</nav>
    ${discoveryWarning ? '<p class="notice">' + esc(discoveryWarning) + '</p>' : ''}
    <section class="panel command-reference">
      <div class="section-head"><h2>${esc(group.title)}</h2></div>
      ${group.help ? `<details class="command-guide"><summary>Category help</summary><div class="command-guide-body"><pre>${esc(group.help)}</pre></div></details>` : ''}
      ${group.category === 'cli' ? `<details class="command-guide"><summary>Global flags</summary><div class="command-guide-body"><pre>${esc(universalFlags)}</pre></div></details>` : ''}
      ${group.commands.map(commandDetails).join('')}
    </section>`;
  return {title:group.title, body};
}

function terminal(session, token) {
  const prompt = process.platform === 'win32' ? 'PS&gt;' : '$';
  return `<section class="terminal" data-terminal data-session="${esc(session)}" data-token="${esc(token)}" aria-label="Project terminal">
    <div class="terminal-bar shell"><button type="button" class="terminal-toggle" data-terminal-toggle aria-label="Open terminal" title="Open terminal" aria-expanded="false" aria-controls="terminal-body">
      <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5-5 5 5"/></svg>
    </button></div>
    <div id="terminal-body" class="terminal-body" hidden><div class="shell">
      <div class="terminal-log" tabindex="0" role="log" aria-label="Shell output" data-terminal-log><pre></pre></div>
      <form class="terminal-input" data-console-command>
        <label><span aria-hidden="true" data-prompt>${prompt}</span><span class="visually-hidden">Shell command</span><input name="command" maxlength="16384" autocomplete="off" spellcheck="false"></label>
      </form>
    </div></div>
  </section>`;
}

module.exports = {documentationPage, terminal};
