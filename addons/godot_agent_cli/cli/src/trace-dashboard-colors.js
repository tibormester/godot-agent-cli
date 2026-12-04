const {createHash} = require('node:crypto');
const {commandCategory} = require('./trace-dashboard-catalog');
const {esc} = require('./trace-view');

const editor = new Set(['scene save', 'scene open', 'play', 'stop']);
const reading = /^(?:inspect|watch|screenshot|class |scene (?:tree|current|info)|node get|file (?:read|list)|ignore list|traces (?:report|view|show|status|dashboard|findings|packets)\b)/;
const writing = /^(?:scene load|node |file |ignore |mark|click|drag|release|hover|scroll|key|act|enter text|eval|traces (?:record|correct|enable|disable|parameters|prepare|finish)\b)/;

function hash(value) {
  return createHash('sha256').update(value).digest().readUInt16BE();
}

function fallbackHue(prefix, parent) {
  const seed = hash(prefix);
  return parent === undefined ? seed % 360 : (parent + 40 + (seed % 9) * 35 + (seed >> 8) % 13) % 360;
}

function projectPalette(registry) {
  const hues = new Map();
  const children = new Map();
  for (const command of registry) {
    if (command?.origin !== 'project' || typeof command.name !== 'string' || !/^[\w-]+(?: [\w-]+)*$/.test(command.name)) continue;
    const words = command.name.split(' ');
    let parent = '';
    for (const [i, word] of words.entries()) {
      const prefix = parent ? parent + ' ' + word : word;
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent).add(prefix);
      const hue = Array.isArray(command.dashboard_hues) && command.dashboard_hues[i];
      if (Number.isInteger(hue) && hue >= 0 && hue < 360) hues.set(prefix, hue);
      parent = prefix;
    }
  }
  for (const [parent, siblings] of children) {
    const taken = [...siblings].filter(prefix => hues.has(prefix)).map(prefix => hues.get(prefix));
    const spacing = Math.min(28, Math.floor(180 / siblings.size));
    for (const prefix of [...siblings].sort()) {
      if (hues.has(prefix)) continue;
      let hue = fallbackHue(prefix, hues.get(parent));
      while (taken.some(value => Math.min(Math.abs(hue - value), 360 - Math.abs(hue - value)) < spacing)) hue = (hue + 37) % 360;
      taken.push(hue);
      hues.set(prefix, hue);
    }
  }
  return hues;
}

function commandColors(overrides = new Map()) {
  const tags = new Map();
  const color = (label, kind, hue) => `<span class="command-token command-${kind}"${hue === undefined ? '' : ' data-command-hue="' + hue + '"'}>${esc(label)}</span>`;

  function tag(verb, origin) {
    const key = `${origin}:${verb}`;
    if (tags.has(key)) return tags.get(key);
    const category = commandCategory(verb, origin);
    let html;
    if (category === 'project' && verb) {
      const words = verb.split(' ');
      let parent;
      html = words.map((word, i) => {
        const prefix = words.slice(0, i + 1).join(' ');
        const hue = overrides.get(prefix) ?? fallbackHue(prefix, parent);
        parent = hue;
        return color(word, 'project', hue);
      }).join(' ');
    } else {
      const kind = editor.has(verb) ? 'editor' : reading.test(verb) ? 'read' : writing.test(verb) ? 'write' : 'utility';
      const base = {read:199, write:23, editor:323}[kind];
      const hue = base === undefined ? undefined : base + hash(verb.split(' ')[0]) % 23;
      html = color(verb, kind, hue);
    }
    tags.set(key, html);
    return html;
  }

  function invocation(command, event) {
    const verb = event.verb;
    if (!verb) return esc(command);
    const words = verb.split(' ');
    const tokens = [...command.matchAll(/"(?:\\.|[^"\\])*"|[^"\s]+/g)];
    const offset = tokens[0]?.[0] === 'gdli' ? 1 : 0;
    const start = tokens.findIndex((token, i) => i >= offset && token[0] === words[0] &&
      words.every((word, shift) => tokens[i + shift]?.[0] === word));
    if (start === -1) return esc(command);
    const commandName = tokens[start].index;
    const last = tokens[start + words.length - 1];
    return esc(command.slice(0, commandName)) + tag(verb, event.verbOrigin) + esc(command.slice(last.index + last[0].length));
  }
  return {tag, invocation};
}

module.exports = {projectPalette, commandColors};
