const fs = require('node:fs');

// Harness-owned databases are optional. Older Node versions and changed or
// locked schemas simply leave the corresponding metadata unavailable.
function readOnly(file, query) {
  let db;
  try {
    if (!fs.statSync(file, {throwIfNoEntry: false})?.isFile()) return;
    const {DatabaseSync} = require('node:sqlite');
    db = new DatabaseSync(file, {readOnly: true, allowExtension: false});
    db.exec('PRAGMA trusted_schema=OFF');
    return query(db);
  } catch { return undefined; }
  finally { if (db) db.close(); }
}

module.exports = {readOnly};
