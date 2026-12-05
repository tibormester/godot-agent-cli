const {packetPage} = require('./trace-archive');
const {finding, findingPage, isFinished} = require('./trace-review');
const {aliasFor} = require('./trace-alias');
const {labelFor} = require('./trace-harness');
const {excerptLabel, callCount} = require('./trace-report');
const {esc, url, pager, burstTable, timeLabel} = require('./trace-dashboard-ui');
const reviewContext = require('./trace-dashboard-context');

function link(path, params, label) {
  return `<a href="${esc(url(path, params))}">${esc(label)}</a>`;
}

function section(title, content) {
  return `<section class="panel"><div class="section-head"><h2>${esc(title)}</h2></div>${content}</section>`;
}

function table(columns, rows, empty) {
  if (!rows.length) return `<p class="empty">${esc(empty)}</p>`;
  const headers = columns.map(label => `<th scope="col">${esc(label)}</th>`).join('');
  const body = rows.map(cells => '<tr>' + cells.map(c => `<td>${c}</td>`).join('') + '</tr>').join('');
  return `<div class="table-scroll"><table class="data-table"><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function findingsTable(items, empty, progress) {
  return table(['Finding', ...(progress ? ['Evolution'] : []), 'Latest entry', 'Updated (UTC)'], items.map(f => [
    link('/finding', {id: f.id}, f.claim),
    ...(progress ? [progress.findingStatus(f.id)] : []),
    esc(f.latestKind || 'Original claim'), timeLabel(f.at),
  ]), empty);
}

function reviewsIndex(root, q, progress, evolutionView) {
  const tab = q.tab || 'findings';
  if (!['packets', 'findings'].includes(tab)) throw Object.assign(new Error('Choose packets or findings.'), {statusCode: 400});
  const navigation = ['findings','packets'].map(key =>
    `<a href="${esc(url('/reviews', {tab: key}))}"${key === tab ? ' aria-current="page"' : ''}>${key === 'packets' ? 'All packets' : 'By finding'}</a>`).join('');
  let body = `<div class="page-head"><h1>Reviews</h1></div><nav class="tabs" aria-label="Review type">${navigation}</nav>`;
  const range = {offset: q.offset, limit: q.rows};
  let page, contents;
  if (tab === 'findings') {
    page = findingPage(root, {...range, packetId: q.packet});
    const scope = q.packet ? `<p class="meta">Citing packet ${link('/packet', {id: q.packet}, aliasFor(q.packet))}</p>` : '';
    const allHeaders=findingPage(root,{}).items;
    contents = scope + require('./trace-dashboard-review-groups').render(root,page,allHeaders,
      evolutionView || require('./trace-dashboard-evolution').readEvolution(root),progress);
  } else {
    page = packetPage(root, range);
    contents = table(['Packet','Kind', 'Calls', 'Review', 'Prepared (UTC)'], page.items.map(p => [
      link('/packet', {id: p.id}, p.alias),p.source==='experiment' ? 'Experiment' : p.source==='development' ? 'Development evidence' : esc(p.source), esc(p.calls), progress ? progress.packetStatus(p) : p.finished ? 'Reviewed' : 'Open', timeLabel(p.at),
    ]), 'No evidence packets on this page. Prepare one with gdli traces prepare.');
  }
  const pagination = pager('/reviews', q, page.matched, page.items.length, tab);
  body += progress ? progress.reviewList(tab, contents + pagination) :
    section(tab === 'packets' ? 'Evidence packets' : 'Findings', contents) + pagination;
  return {title: 'Reviews', body};
}

function packetDetail(root, q, queries, progress) {
  const {packet, matched, bursts} = queries.list({packet: q.id, offset: q.offset, rows: q.rows, refresh: q.refresh});
  const title = aliasFor(packet.id);
  let body = `<nav class="breadcrumbs" aria-label="Breadcrumb">${link('/reviews', {tab: 'packets'}, 'Reviews')} / Packet</nav>
    <div class="page-head"><div><h1>${esc(title)}</h1><p class="meta">${timeLabel(packet.at)} UTC · ${esc(callCount(packet.calls))} · ${isFinished(root, packet) ? 'Reviewed' : 'Open'}</p>
    ${packet.feature ? `<p>${esc(packet.feature)}</p>` : ''}</div></div>`;
  body += reviewContext.controls(packet.id);
  const members = burstTable(bursts, {packet: packet.id});
  if (packet.execution) body+=`<p class="meta">Evaluator: ${require('./trace-dashboard-review-groups').evaluator(packet.execution)}</p>`;
  const related = findingPage(root, {packetId: packet.id, limit: 5});
  body += progress?.packetDetail({...packet, finished:isFinished(root, packet)}, related.items.map(f => f.id)) || '';
  body += section('Frozen bursts', members + pager('/packet', {id: packet.id, offset: q.offset, rows: q.rows}, matched, bursts.length, 'bursts'));
  body += section('Citing findings', findingsTable(related.items, 'No findings cite this packet.', progress) +
    (related.matched > related.items.length ? `<p>${link('/reviews', {tab: 'findings', packet: packet.id}, 'View all ' + related.matched + ' findings')}</p>` : ''));
  return {title, body};
}

function citations(entry) {
  if (!entry.packetId) return '';
  const packet = link('/packet', {id: entry.packetId}, aliasFor(entry.packetId));
  const bursts = entry.burstIds.map(id => link('/burst', {packet: entry.packetId, id}, aliasFor(id))).join(' · ');
  return `<p class="meta">Packet ${packet} · ${entry.burstIds.length === 1 ? 'Burst' : 'Bursts'} ${bursts}</p>`;
}

function savedExcerpts(entry, packetId) {
  return (entry.transcriptContext || entry.codexContext || []).map(({burstId, context}) => {
    const rows = context.evidence.map(item => `<li><strong>${esc(excerptLabel(item, context.harness))}</strong>
      <p class="review-text">${esc(item.text)}</p></li>`).join('');
    const burst = link('/burst', {packet: packetId, id: burstId}, aliasFor(burstId));
    return `<details><summary>Saved excerpts · ${esc(labelFor(context.harness || 'codex'))} · ${esc(aliasFor(burstId))}</summary>
      <p class="meta">Frozen burst ${burst}</p>${context.summary ? `<p>${esc(context.summary)}</p>` : ''}<ul>${rows}</ul></details>`;
  }).join('');
}

function findingDetail(root, q, progress) {
  const f = finding(root, q.id);
  const title = aliasFor(f.id);
  let body = `<nav class="breadcrumbs" aria-label="Breadcrumb">${link('/reviews', {tab: 'findings'}, 'Reviews')} / Finding</nav>
    <div class="page-head"><div><h1>${esc(title)}</h1><p class="meta">${timeLabel(f.at)} UTC${f.by ? ' · ' + esc(f.by) : ''}</p></div></div>`;
  body += reviewContext.controls(f.id);
  body += progress?.findingDetail(f.id) || '';
  body += section('Original claim', `<p class="review-text">${esc(f.claim)}</p>${f.note ? `<p class="review-text">${esc(f.note)}</p>` : ''}${citations(f)}${savedExcerpts(f, f.packetId)}`);
  if (f.warnings?.length) body += `<p class="meta">${f.warnings.map(esc).join(' · ')}</p>`;
  const revisions = f.revisions.map(r => `<article><h3>${esc([r.kind, r.verdict || r.disposition].filter(Boolean).join(' · '))}</h3>
    <p class="meta">${timeLabel(r.at)} UTC${r.by ? ' · ' + esc(r.by) : ''}</p><p class="review-text">${esc(r.note)}</p>
    ${citations(r)}${savedExcerpts(r, r.packetId || f.packetId)}</article>`).join('');
  body += section('Revision history', revisions || '<p class="empty">No revisions recorded.</p>');
  return {title, body};
}

function reviewPage(root, pathname, query, queries, progress, evolutionView) {
  const q = {offset: 0, rows: 50, ...query};
  if (pathname === '/reviews') return reviewsIndex(root, q, progress, evolutionView);
  if (!q.id) throw Object.assign(new Error('Select a packet or finding.'), {statusCode: 400});
  if (pathname === '/packet') return packetDetail(root, q, queries, progress);
  if (pathname === '/finding') return findingDetail(root, q, progress);
  throw Object.assign(new Error('Unknown review page.'), {statusCode: 404});
}

module.exports = {reviewPage};
