const fs = require('node:fs');
const path = require('node:path');
const {SOURCE_EVOLUTION, PACKED_EVOLUTION} = require('./install');

const addon = path.join(__dirname, '../..');
const evolution = fs.existsSync(path.join(SOURCE_EVOLUTION, 'plugin.cfg')) ? SOURCE_EVOLUTION : PACKED_EVOLUTION;
const guideList = [
  {id:'quickstart', title:'Add-on quickstart', file:'README.md'},
  {id:'cli', title:'CLI guide', file:'cli/README.md'},
  {id:'plugins', title:'Plugin authoring', file:'cli/docs/PLUGINS.md'},
  {id:'tracing', title:'Tracing and evidence', file:'cli/docs/TRACING.md'},
  {id:'evolution', title:'Evolution', file:'../gdli_evolution/README.md', source:path.join(evolution, 'README.md')},
  {id:'evolution-reference', title:'Evolution reference', file:'../gdli_evolution/REFERENCE.md', source:path.join(evolution, 'REFERENCE.md')},
  {id:'skills', title:'Agent skills', file:'skills/'},
];

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[char]);
}

function headingId(text) {
  return text.toLowerCase().replace(/[\p{P}\p{S}]/gu, char => char === '-' || char === '_' ? char : '')
    .trim().replace(/\s+/g, '-');
}

function markdownHtml(markdown, resolveLink) {
  function inline(text) {
    const pattern = /`([^`]+)`|\[([^\]]+)\]\(([^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
    let html = '', cursor = 0;
    for (const match of text.matchAll(pattern)) {
      const [, code, label, url, bold, emphasis] = match;
      html += escapeHtml(text.slice(cursor, match.index));
      if (code !== undefined) html += '<code>' + escapeHtml(code) + '</code>';
      if (label !== undefined) {
        const href = resolveLink(url);
        html += href ? '<a href="' + escapeHtml(href) + '">' + inline(label) + '</a>' : inline(label);
      }
      if (bold !== undefined) html += '<strong>' + escapeHtml(bold) + '</strong>';
      if (emphasis !== undefined) html += '<em>' + escapeHtml(emphasis) + '</em>';
      cursor = match.index + match[0].length;
    }
    return html + escapeHtml(text.slice(cursor));
  }
  const heading = /^(#{1,6})\s+(.+)$/;
  const list = /^\s*(-|\*|\+|\d+\.)\s+(.+)$/;
  const fence = /^\s*```/;
  const table = line => /^\|.*\|\s*$/.test(line || '');
  const rows = markdown.replace(/^\uFEFF/, '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').split(/\r?\n/);
  const blocks = [], usedIds = new Map();
  const toc = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i++];
    if (!row.trim()) continue;
    const header = row.match(heading);
    if (header) {
      const depth = header[1].length;
      const label = header[2].replace(/[\x60*]/g, '');
      const base = headingId(label);
      const duplicate = usedIds.get(base) || 0;
      usedIds.set(base, duplicate + 1);
      const id = base + (duplicate ? '-' + duplicate : '');
      if (depth <= 2) toc.push({label, id, depth});
      blocks.push('<h' + depth + ' id="' + escapeHtml(id) + '">' + inline(header[2]) + '</h' + depth + '>');
    } else if (fence.test(row)) {
      const code = [];
      while (i < rows.length && !fence.test(rows[i])) code.push(rows[i++]);
      i++;
      blocks.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
    } else if (table(row) && /^\|[\s:|-]+\|\s*$/.test(rows[i] || '')) {
      const cells = (line, el) => '<tr>' + line.trim().slice(1, -1).split(/\|(?![^`]*`(?:[^`]*`[^`]*`)*[^`]*$)/)
        .map(value => '<' + el + '>' + inline(value.trim()) + '</' + el + '>').join('') + '</tr>';
      const head = cells(row, 'th');
      const body = [];
      i++;
      while (table(rows[i])) body.push(cells(rows[i++], 'td'));
      blocks.push('<div class="table-wrap"><table><thead>' + head + '</thead><tbody>' + body.join('') + '</tbody></table></div>');
    } else if (list.test(row)) {
      const first = row.match(list);
      const kind = first[1].endsWith('.') ? 'ol' : 'ul';
      const entries = [first[2]];
      let next;
      while ((next = (rows[i] || '').match(list)) && next[1].endsWith('.') === (kind === 'ol')) {
        entries.push(next[2]);
        i++;
      }
      blocks.push('<' + kind + '>' + entries.map(entry => '<li>' + inline(entry) + '</li>').join('') + '</' + kind + '>');
    } else {
      const lines = [row.trim()];
      while (rows[i]?.trim() && !heading.test(rows[i]) && !fence.test(rows[i]) && !list.test(rows[i]) && !table(rows[i])) lines.push(rows[i++].trim());
      blocks.push('<p>' + inline(lines.join(' ')) + '</p>');
    }
  }
  return {html:blocks.join('\n'), toc};
}

function packagedSkills() {
  const base = path.join(addon, 'skills');
  try {
    const skillFiles = [];
    for (const entry of fs.readdirSync(base, {withFileTypes:true})) {
      if (!/^gdli-[\w-]+$/.test(entry.name) || !entry.isDirectory()) continue;
      const directory = 'skills/' + entry.name;
      const file = directory + '/SKILL.md';
      if (!fs.existsSync(path.join(addon, file))) continue;
      const title = entry.name.slice(5).replaceAll('-', ' ');
      skillFiles.push({id:entry.name, title:title[0].toUpperCase() + title.slice(1), file});
      const standards = directory + '/references/standards.md';
      if (fs.existsSync(path.join(addon, standards))) {
        skillFiles.push({id:entry.name + '-standards', title:'Review standards', file:standards, reference:true});
      }
    }
    return skillFiles;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

function packagedGuides() {
  const skills = packagedSkills();
  const all = guideList.concat(skills);
  const byId = new Map(all.map(guide => [guide.id, guide]));
  // Links follow the installed add-on layout even when npm uses a different package folder.
  const byFile = new Map(all.map(guide => [path.posix.resolve('/addons/godot_agent_cli', guide.file), guide]));
  const documents = guideList.map(({id, title}) => ({id, title}));
  function urlFor(guide, hash) { return '/docs?doc=' + encodeURIComponent(guide.id) + (hash ? '#' + encodeURIComponent(hash) : ''); }
  function document(id) {
    const guide = byId.get(id);
    if (!guide) return null;
    const {title, file} = guide;
    const source = id === 'skills' ? ['# Agent skills', '', ...skills.filter(skill => !skill.reference).map(skill => '- [' + skill.title + '](' + skill.file.slice('skills/'.length) + ')')].join('\n')
      : fs.readFileSync(guide.source || path.join(addon, file), 'utf8');
    const rendered = markdownHtml(source, link => {
      if (/^https?:\/\//i.test(link)) return link;
      if (/^(?:[a-z\w+.-]+:|\/|\\)/i.test(link)) return '';
      const [relative, hash] = link.split('#', 2);
      if (!relative) return hash ? '#' + encodeURIComponent(hash) : '';
      const dir = file.endsWith('/') ? file : path.posix.dirname(file);
      const target = byFile.get(path.posix.resolve('/addons/godot_agent_cli', dir, relative));
      return target ? urlFor(target, hash) : '';
    });
    return {id, title, ...rendered};
  }
  return {documents, document};
}

module.exports = { packagedGuides };
