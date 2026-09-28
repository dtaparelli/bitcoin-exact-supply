import { DatabaseSync, backup } from 'node:sqlite';
import { openSync, closeSync, statSync } from 'node:fs';
import { compactDatabase } from '../src/compact-storage.js';
const [source, destination] = process.argv.slice(2);
if (!source || !destination) throw new Error('Usage: node scripts/compact-store.js SOURCE NEW_DESTINATION');
closeSync(openSync(destination, 'wx'));
const original = new DatabaseSync(source, { readOnly: true });
try { await backup(original, destination); } finally { original.close(); }
const db = new DatabaseSync(destination);
try {
  compactDatabase(db);
  db.exec('VACUUM');
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok'
    || db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Converted database failed integrity checks');
} finally { db.close(); }
console.log(JSON.stringify({source,destination,sourceBytes:statSync(source).size,destinationBytes:statSync(destination).size}));
