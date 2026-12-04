const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {pipeline} = require('node:stream/promises');

function createTranscriptLinks() {
  const grants = new Map();
  const unavailable = () => Object.assign(new Error('This transcript is unavailable. Reopen transcript excerpts from the burst.'), {statusCode:404});
  const identity = stat => stat.isFile() && stat.dev + '/' + stat.ino + '/' + stat.birthtimeMs;

  function links(archives = []) {
    return archives.flatMap(archive => {
      try {
        const file = fs.realpathSync(archive.file);
        const id = identity(fs.statSync(file));
        if (!id) return [];
        const entry = [...grants].find(([, a]) => a.file === file && a.session === archive.session && a.id === id);
        const token = entry?.[0] || randomUUID();
        grants.delete(token);
        grants.set(token, {...archive, file, id});
        if (grants.size > 128) grants.delete(grants.keys().next().value);
        return [{token, location:archive.file, name:path.basename(archive.file), kind:archive.kind}];
      } catch { return []; }
    });
  }

  async function open(token, req, res) {
    const archive = grants.get(token);
    if (!archive) throw unavailable();
    let file;
    try {
      file = await fs.promises.open(archive.file, 'r');
      if (identity(await file.stat()) !== archive.id || fs.realpathSync(archive.file) !== archive.file) throw unavailable();
    } catch {
      await file?.close();
      throw unavailable();
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    try {
      if (archive.kind === 'opencode') {
        const result = require('./trace-opencode').exportSession(archive.file, archive.session);
        if (!result) throw unavailable();
        if (result.tooLarge) throw Object.assign(new Error('This session is too large for the browser. Use opencode export ' + archive.session + '.'), {statusCode:413});
        res.setHeader('Content-Disposition', 'attachment; filename="opencode-session.json"');
        res.end(req.method === 'HEAD' ? undefined : result.data);
      } else {
        res.setHeader('Content-Disposition', 'attachment; filename="transcript.jsonl"');
        if (req.method === 'HEAD') res.end();
        else await pipeline(file.createReadStream({autoClose:false}), res);
      }
    } finally {
      await file.close();
    }
  }

  return {links, open};
}

module.exports = {createTranscriptLinks};
