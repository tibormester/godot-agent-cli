const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');
const {createQueries} = require('./trace-dashboard-query');
const ui = require('./trace-dashboard-ui');
const {reviewPage} = require('./trace-dashboard-reviews');
const evolution = require('./trace-dashboard-evolution');
const benchmarks = require('./trace-dashboard-benchmarks');
const reviewContext = require('./trace-dashboard-context');
const {createProgress} = require('./trace-dashboard-progress');
const {createDashboardDocs} = require('./trace-dashboard-docs');
const {documentationPage, terminal} = require('./trace-dashboard-docs-ui');
const {createShell} = require('./trace-dashboard-shell');
const {createTranscriptLinks} = require('./trace-dashboard-transcript');
const {status} = require('./trace-store');
const diagnostics = require('./trace-diagnostics');
const time = require('../dashboard/dashboard-time');

const assets = new Map([
  ['/assets/dashboard.css', ['dashboard.css', 'text/css']],
  ['/assets/dashboard.js', ['dashboard.js', 'text/javascript']],
  ['/assets/dashboard-time.js', ['dashboard-time.js', 'text/javascript']],
  ['/assets/dashboard-controls.js', ['dashboard-controls.js', 'text/javascript']],
  ['/assets/dashboard-console.js', ['dashboard-console.js', 'text/javascript']],
  ['/assets/dashboard-evolution.js', ['dashboard-evolution.js', 'text/javascript']],
  ['/assets/dashboard-evaluator-settings.js', ['dashboard-evaluator-settings.js', 'text/javascript']],
  ['/assets/dashboard-benchmarks.js', ['dashboard-benchmarks.js', 'text/javascript']],
  ['/assets/gdli.svg', ['gdli.svg', 'image/svg+xml']],
]);
const traceFilters = ['source', 'includeReview', 'harness', 'outcome', 'from', 'to', 'refresh'];
const repeatedFilters = new Set(['target', 'command', 'excludeCommand']);
const routes = {
  '/': traceFilters,
  '/bursts': [...traceFilters, 'offset', 'rows'],
  '/sessions': [...traceFilters, 'offset', 'rows'],
  '/session': [...traceFilters, 'id', 'offset', 'rows'],
  '/burst': [...traceFilters, 'id', 'packet', 'offset', 'rows', 'context', 'version', 'minDurationMs', 'maxDurationMs', 'embed', ...repeatedFilters],
  '/reviews': ['tab', 'packet', 'offset', 'rows'],
  '/packet': ['id', 'offset', 'rows', 'refresh'],
  '/finding': ['id'],
  '/docs': ['doc', 'group', 'refresh'],
  '/transcript': ['token'],
  '/evolution': [],
  '/evolution/diff': ['id', 'attempt'],
  '/evolution/context': ['id','attempt'],
  '/benchmarks': [],
  '/benchmarks/cases': ['id', 'create', 'saved'],
  '/benchmarks/new': ['case', 'mode', 'baseline', 'candidate'],
  '/benchmarks/run': ['id'],
  '/benchmarks/artifact': ['id', 'name'],
};
const benchmarkPages = new Map([
  ['/benchmarks', benchmarks.runsPage], ['/benchmarks/cases', benchmarks.casesPage],
  ['/benchmarks/new', benchmarks.newRunPage], ['/benchmarks/run', benchmarks.runPage],
]);

function httpError(statusCode, message) {
  return Object.assign(new Error(message), {statusCode});
}

function queryFor(url) {
  const allowed = routes[url.pathname];
  const q = {};
  const seen = new Set();
  const selections = new Map();
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key) || value.length > 200 || seen.has(key)) {
      throw httpError(400, 'Invalid query parameter: ' + key);
    }
    if (repeatedFilters.has(key)) {
      if (value) {
        if (!selections.has(key)) selections.set(key, new Set());
        selections.get(key).add(value);
      }
      continue;
    }
    seen.add(key);
    if (value) q[key] = value;
  }
  for (const [key, values] of selections) q[key] = [...values];
  if (q.target) {
    q.target = q.target.includes('both') ? ['game', 'editor'] : q.target.filter(target => ['game', 'editor'].includes(target));
    if (!q.target.length) delete q.target;
  }
  for (const key of ['context', 'refresh', 'includeReview', 'embed']) {
    if (q[key] === undefined) continue;
    if (!['0', '1', 'true', 'false', 'on'].includes(q[key])) throw httpError(400, 'Invalid ' + key);
    q[key] = ['1', 'true', 'on'].includes(q[key]);
  }
  for (const [key, fallback, min, max] of [['offset', 0, 0, Number.MAX_SAFE_INTEGER], ['rows', 50, 1, 200]]) {
    const value = q[key] ?? String(fallback);
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw httpError(400, 'Invalid ' + key);
    q[key] = Number(value);
  }
  const choices = {
    harness:['codex', 'claude', 'opencode', 'pi', 'human', 'unknown'],
    outcome:['ok', 'error', 'unknown'], tab:['packets', 'findings'],
  };
  for (const [key, values] of Object.entries(choices)) {
    if (q[key] && !values.includes(q[key])) throw httpError(400, 'Unknown ' + key + ': ' + q[key]);
  }
  if (q.from || q.to) {
    try { time.range(q.from, q.to); } catch (error) { throw httpError(400, error.message); }
  }
  // Existing bookmarks still open the burst. A legacy explicit review link is an opt-in.
  if (q.source === 'review') q.includeReview ??= true;
  delete q.source;
  if (['/burst', '/packet', '/finding', '/session'].includes(url.pathname) && !q.id) throw httpError(400, 'Missing ID');
  return q;
}

async function jsonInput(req) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) {
    throw httpError(415, 'Send a JSON command.');
  }
  let size = 0;
  const chunks = [];
  // Escaped JSON strings can occupy several bytes per command character.
  const limit = 64 * 1024;
  if (Number(req.headers['content-length']) > limit) throw httpError(413, 'Command is too long.');
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'Command is too long.');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw httpError(400, 'Invalid JSON command.'); }
  return body;
}

async function consoleInput(req) {
  const body = await jsonInput(req);
  if (!body || typeof body.command !== 'string') throw httpError(400, 'Enter a shell command.');
  return body.command;
}

function projectDetails(root) {
  const file = path.join(root, 'project.godot');
  if (!fs.existsSync(file)) throw new Error('Run gdli traces dashboard from a Godot project.');
  const match = fs.readFileSync(file, 'utf8').match(/^config\/name\s*=\s*("(?:\\.|[^"\\\r\n])*")/m);
  if (match) {
    try { return JSON.parse(match[1]) || path.basename(root); } catch { /* Use the project directory. */ }
  }
  return path.basename(root);
}

async function startDashboard(root, {port} = {}) {
  const project = projectDetails(root);
  // Stable per checkout so bookmarks can survive a restart and parallel projects can coexist.
  port ??= 42000 + createHash('sha256').update(fs.realpathSync(root)).digest().readUInt16BE() % 6000;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Choose a port from 0 to 65535.');
  const queries = createQueries(root);
  const docs = createDashboardDocs(root);
  const consoleToken = randomBytes(32).toString('hex');
  const shell = createShell(root, docs.session);
  const consolePanel = terminal(docs.session, consoleToken);
  const transcripts = createTranscriptLinks();
  const files = new Map([...assets].map(([url, [name, type]]) => [url, {
    data:fs.readFileSync(path.join(__dirname, '../dashboard', name)), type,
  }]));

  const server = http.createServer(async (req, res) => {
    const host = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + host;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const contentSecurityPolicy = "default-src 'none'; style-src 'self'; img-src 'self'; script-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";
    res.setHeader('Content-Security-Policy', contentSecurityPolicy);
    const send = (code, type, data) => {
      res.writeHead(code, {'Content-Type':type + '; charset=utf-8'});
      res.end(req.method === 'HEAD' ? undefined : data);
    };
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
      return send(403, 'text/plain', 'Use the local address printed by GDLI.');
    }
    let active = 'Overview';
    try {
      const url = new URL(req.url, origin);
      if (url.origin !== origin || req.url.length > 4096) throw httpError(400, 'Invalid dashboard URL');
      const route = url.pathname;
      if (route === '/benchmarks/action') {
        const json = (code, data) => send(code, 'application/json', JSON.stringify(data));
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(405, {error:'Use the controls on the Benchmarks page.'});
        }
        if (req.headers['x-gdli-console'] !== consoleToken || req.headers.origin !== origin || url.search ||
          ![undefined, 'same-origin'].includes(req.headers['sec-fetch-site'])) {
          return json(403, {error:'Use the Benchmark controls from this dashboard.'});
        }
        try {
          const result = await benchmarks.action(root, await jsonInput(req));
          return json(result.status, result.data);
        } catch (error) {
          return json(error.statusCode || 500, {error:error.statusCode ? error.message : 'Unable to update this benchmark.'});
        }
      }
      if (['/evolution/action','/evolution/limits','/evolution/evaluators'].includes(route)) {
        const json = (code, data) => send(code, 'application/json', JSON.stringify(data));
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(405, {error:'Use the controls on the Evolution page.'});
        }
        if (req.headers['x-gdli-console'] !== consoleToken || req.headers.origin !== origin || url.search ||
          ![undefined, 'same-origin'].includes(req.headers['sec-fetch-site'])) {
          return json(403, {error:'Use the Evolution controls from this dashboard.'});
        }
        try {
          const action=route==='/evolution/evaluators' ? require('./trace-dashboard-evaluator-settings').save : route==='/evolution/limits' ? evolution.saveAllowances : evolution.action;
          const result=await action(root, await jsonInput(req));
          return json(result.job==='decision-saved' ? 202 : 200,result);
        }
        catch (error) { return json(error.statusCode || 500, {error:error.statusCode ? error.message : 'Unable to update Evolution. Reload its current status.'}); }
      }
      if (route === '/console') {
        const json = (code, data) => send(code, 'application/json', JSON.stringify(data));
        if (!['GET', 'POST'].includes(req.method)) {
          res.setHeader('Allow', 'GET, POST');
          return json(405, {error:'Use the terminal on this dashboard.'});
        }
        if (req.headers['x-gdli-console'] !== consoleToken ||
          ![undefined, 'same-origin'].includes(req.headers['sec-fetch-site']) ||
          (req.method === 'POST' && (req.headers.origin !== origin || url.search))) {
          return json(403, {error:'Open the terminal from this dashboard.'});
        }
        try {
          if (req.method === 'GET') {
            const after = Number(url.searchParams.get('after') ?? 0);
            if (!Number.isSafeInteger(after) || after < 0) return json(400, {error:'Invalid terminal cursor.'});
            return shell.stream(res, after);
          }
          shell.write(await consoleInput(req));
          return json(202, {accepted:true});
        }
        catch (error) { return json(error.statusCode || 500, {error:error.statusCode ? error.message : 'Unable to use the shell.'}); }
      }
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.setHeader('Allow', 'GET, HEAD');
        return send(405, 'text/plain', 'Use GET or HEAD for dashboard pages.');
      }
      const asset = files.get(route);
      if (asset) return send(200, asset.type, asset.data);
      if (!Object.hasOwn(routes, route)) throw httpError(404, 'This dashboard page does not exist.');
      const q = queryFor(url);
      if (route === '/benchmarks/artifact') {
        if (req.headers['x-gdli-console'] !== consoleToken || ![undefined, 'same-origin'].includes(req.headers['sec-fetch-site'])) {
          return send(403, 'text/plain', 'Open the evidence from this dashboard.');
        }
        if (!q.id || !q.name) return send(400, 'text/plain', 'Choose a benchmark artifact.');
        try { return send(200, 'text/plain', await benchmarks.artifact(root, q.id, q.name)); }
        catch (error) { return send(error.statusCode || 404, 'text/plain', 'Benchmark artifact is unavailable.'); }
      }
      if (benchmarkPages.has(route)) {
        active = 'Benchmarks';
        const {title, body} = benchmarkPages.get(route)(root, q);
        return send(200, 'text/html', ui.layout({project, title, active, body, consolePanel}));
      }
      if (route==='/evolution/context') {
        if (![undefined,'same-origin','none'].includes(req.headers['sec-fetch-site'])) throw httpError(403,'Copy review context from this dashboard.');
        return send(200,'text/plain',reviewContext.context(root,q,origin,evolution.readEvolution(root)));
      }
      if (route === '/burst' && q.embed) {
        res.setHeader('Content-Security-Policy', contentSecurityPolicy.replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
      }
      if (route === '/transcript') {
        if (![undefined, 'same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw httpError(403, 'Open the transcript from this dashboard.');
        await transcripts.open(q.token, req, res);
        return;
      }
      let title, body;
      const evolutionView = evolution.readEvolution(root);
      const progress = createProgress(root, evolutionView);
      if (route === '/') {
        title = 'Overview';
        body = ui.overviewPage({...queries.overview(q), sessions:queries.sessions({...q, rows:8, offset:0})}, {...status(root), errors:diagnostics.issues(root)}, q, progress.overview());
      } else if (route === '/sessions' || route === '/session') {
        active = 'Sessions';
        if (route === '/sessions') {
          title = 'Sessions';
          body = ui.sessionsPage(queries.sessions(q), q);
        } else {
          const data = await queries.session(q);
          title = data.session.title;
          body = ui.sessionPage(data, q, transcripts.links(data.archives));
        }
      } else if (route === '/bursts' || route === '/burst') {
        active = 'Bursts';
        if (route === '/bursts') {
          title = 'Bursts';
          body = ui.burstsPage(queries.list(q), q);
        } else {
          const data = await queries.detail({...q, burst:q.id});
          title = data.burst.alias;
          const b = data.burst;
          body = ui.burstPage(data, q, transcripts.links(b.context?.archives), await docs.burstCommands());
        }
      } else if (route === '/docs') {
        active = 'Documentation';
        ({title, body} = await documentationPage(docs, q));
      } else if (route === '/evolution' || route === '/evolution/diff') {
        active = 'Evolution';
        ({title, body} = route === '/evolution' ? evolution.evolutionPage(root, evolutionView, progress) : evolution.diffPage(root, q));
      } else {
        active = 'Reviews';
        ({title, body} = await reviewPage(root, route, q, queries, progress, evolutionView));
      }
      // Refresh only status regions. Approval forms, filters and reading position
      // remain owned by the user; a status read never executes a worker action.
      if (req.headers['x-gdli-evolution-status'] === '1') return send(200, 'application/json', JSON.stringify({fragments:progress.fragments,requests:evolutionView.requests,
        proposals:evolutionView.findings.map(state=>({id:state.id,status:state.status,revision:state.revision,candidate:state.attempts.at(-1)?.candidateRevision}))}));
      const embedded = route === '/burst' && q.embed;
      if (!embedded && active !== 'Evolution') body = evolution.pendingNotice(evolutionView) + body;
      send(200, 'text/html', ui.layout({project, title, active, body, consolePanel, embedded}));
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      const code = error.statusCode || (/^Unknown |^Finding .*missing/.test(error.message) ? 404 : /^Ambiguous /.test(error.message) ? 400 : 500);
      const title = code === 404 ? 'Page unavailable' : code === 400 ? 'Check the filters' : 'Unable to load this view';
      const body = '<h1>' + title + '</h1><p data-dashboard-error>' + ui.esc(error.message) + '</p><p><a href="/">Return to overview</a></p>';
      send(code, 'text/html', ui.layout({project, title, active, body, consolePanel}));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  }).catch(error => {
    if (error.code === 'EADDRINUSE') throw new Error('Port ' + port + ' is in use. If this dashboard is already running, open http://127.0.0.1:' + port + '/. Otherwise use --port 0 for a free port.');
    throw error;
  });
  // Recover durable decisions on explicit service startup, never on a status GET.
  try { await evolution.resumeRequests(root); }
  catch (error) { console.error('Unable to resume saved Evolution decisions: '+error.message); }
  let closing;
  function cleanup() {
    closing ??= shell.close().finally(docs.close);
    return closing;
  }
  function close() {
    return Promise.all([new Promise(resolve => server.close(resolve)), cleanup()]);
  }
  server.once('close', () => void cleanup().catch(() => {}));
  return {server, close, url:'http://127.0.0.1:' + server.address().port + '/'};
}

module.exports = {startDashboard};
