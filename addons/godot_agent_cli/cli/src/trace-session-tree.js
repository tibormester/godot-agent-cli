// Claude Code and Pi both persist conversation branches as parent-linked JSONL
// entries. Only public text and tool IDs survive decoding in these readers.
const fs = require('node:fs');
const readline = require('node:readline');

async function scanTree(file, wanted, decode) {
  const entries = new Map(), calls = new Map(), results = new Map(), children = new Map();
  const stream = fs.createReadStream(file, {encoding:'utf8'});
  const lines = readline.createInterface({input:stream, crlfDelay:Infinity});
  let line = 0;
  try {
    for await (const raw of lines) {
      line++;
      let row;
      try { row = JSON.parse(raw); } catch { continue; }
      const node = decode(row);
      if (!node || typeof node.id !== 'string') continue;
      node.line = line;
      entries.set(node.id, node);
      if (!children.has(node.parent)) children.set(node.parent, []);
      children.get(node.parent).push(node);
      for (const id of node.calls || []) {
        if (wanted.has(id)) calls.set(id, calls.has(id) ? null : node);
      }
      for (const result of node.results || []) {
        if (wanted.has(result.id)) results.set(result.id, results.has(result.id) ? null : {node, failed:result.failed});
      }
    }
  } finally { lines.close(); stream.destroy(); }

  function note(kind, node) {
    const at = typeof node.at === 'string' && Number.isFinite(Date.parse(node.at)) ? node.at : undefined;
    return {kind, text:node.text, line:node.line, at};
  }
  const matches = new Map(), notes = new Map();
  for (const [id, call] of calls) {
    if (!call) continue;
    let result = results.get(id);
    if (result) {
      let ancestor = result.node;
      const visited = new Set();
      while (ancestor && ancestor !== call && !ancestor.boundary && !visited.has(ancestor.id)) {
        visited.add(ancestor.id);
        ancestor = entries.get(ancestor.parent);
      }
      if (ancestor !== call) result = undefined;
    }
    const tool = {...note('tool', result?.node || call), text: result ? (result.failed ? 'Shell execution failed' : 'Shell returned a result') : 'Shell started'};
    const match = {id, tool, archive:{file, kind:'jsonl'}};
    const ownTurn = !call.foreign && call.calls.every(callId => wanted.has(callId));
    // Sibling branches and parallel unrelated tools cannot supply commentary.
    let adjacent = ownTurn;
    const seen = new Set();
    for (let node = call; node && !seen.has(node.id) && !node.boundary; node = entries.get(node.parent)) {
      seen.add(node.id);
      if (node !== call && (node.calls?.length || node.results?.length || node.foreign)) adjacent = false;
      if (adjacent && node.role === 'assistant' && node.text && !match.commentary) match.commentary = note('commentary', node);
      if (node.role === 'user' && !node.results?.length) {
        if (node.text) match.request = note('request', node);
        break;
      }
    }
    if (ownTurn && result) {
      let next = children.get(result.node.id);
      const visited = new Set();
      while (next?.length === 1) {
        const [node] = next;
        if (node.boundary || visited.has(node.id)) break;
        visited.add(node.id);
        if (node.role === 'assistant' && !node.foreign && node.text) match.response = note('response', node);
        if (node.role) break;
        // Claude emits attachment/progress nodes between a tool result and
        // its public reply. Follow the sole branch without reading their content.
        next = children.get(node.id);
      }
    }
    for (const n of [match.commentary, match.response].filter(Boolean)) {
      // Shared before notes belong at the first call, shared after notes at
      // the last. A reply can also be the preamble to the next call.
      if (!notes.has(n.line) || n.kind === 'response') {
        notes.set(n.line, {...n, toolCallId:id, position:n.kind === 'response' ? 'after' : 'before'});
      }
    }
    matches.set(id, match);
  }
  return {matches, timeline:[...notes.values()].sort((a, b) => a.line - b.line)};
}

// Never silently pick between two copies of the same call.
function mergeTrees(trees) {
  const matches = new Map(), duplicate = new Set(), timeline = [];
  for (const tree of trees) {
    for (const [id, match] of tree.matches) {
      if (matches.has(id)) duplicate.add(id);
      else matches.set(id, match);
    }
    timeline.push(...tree.timeline);
  }
  for (const id of duplicate) matches.delete(id);
  return {matches, timeline:timeline.filter(row => matches.has(row.toolCallId))};
}

module.exports = {scanTree, mergeTrees};
