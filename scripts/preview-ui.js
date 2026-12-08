import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { remainingSubsidyEras } from '../src/bitcoin-node.js';
import { openHistory } from '../src/history-audit.js';

const path = resolve(process.argv[2] || 'data/full-history.sqlite');
const store = openHistory(path);
const html = readFileSync(new URL('../ui/index.html', import.meta.url));
// Load event and output details once per page load. The block slider filters by height.
function readEvents(end) {
  const rewards = store.db.prepare(`
    SELECT h.height, CAST(h.unclaimed_sats - p.unclaimed_sats AS TEXT) AS sats,
           CAST(h.unclaimed_sats AS TEXT) AS cumulative
    FROM history h JOIN history p ON p.height = h.height - 1
    WHERE h.height <= ? AND h.unclaimed_sats > p.unclaimed_sats
    ORDER BY h.height DESC
  `).all(end);
  const overwrites = store.db.prepare(`
    SELECT e.height, json_extract(o.value, '$.creationHeight') AS original,
           json_extract(o.value, '$.txid') AS txid, json_extract(o.value, '$.vout') AS vout,
           json_extract(o.value, '$.valueSats') AS sats
    FROM educational_events e, json_each(e.detail_json, '$.bip30Overwrites') o
    WHERE e.height <= ? ORDER BY e.height DESC
  `).all(end);
  const unspendableOutputs = store.db.prepare(`
    SELECT creation_height AS height, lower(hex(txid)) AS txid, vout,
           CAST(value_sats AS TEXT) AS sats
    FROM active_outputs
    WHERE category = 'proven-impossible-utxo' AND creation_height <= ?
    ORDER BY creation_height DESC, txid, vout
  `).all(end);
  return { rewards, overwrites, unspendableOutputs };
}

const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(html);
    }
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/meta') {
      const state = store.state();
      return res.end(JSON.stringify({ name: path.split('/').pop(), start: state.start_height,
        end: state.last_height, committed: state.last_commit_at,
        events: readEvents(state.last_height ?? -1) }));
    }
    if (url.pathname === '/api/snapshot') {
      const raw = url.searchParams.get('height');
      if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        res.writeHead(400); return res.end(JSON.stringify({error:'Enter a whole block height.'}));
      }
      const snapshot = store.snapshot(Number(raw));
      if (!snapshot) { res.writeHead(404); return res.end(JSON.stringify({error:'Height is outside this database.'})); }
      snapshot.subsidyEras = remainingSubsidyEras(snapshot.height);
      return res.end(JSON.stringify(snapshot));
    }
    res.writeHead(404); res.end(JSON.stringify({error:'Not found'}));
  } catch (error) {
    res.writeHead(500); res.end(JSON.stringify({error:error.message}));
  }
});
server.listen(Number(process.env.PORT || 4173), '127.0.0.1', () => {
  console.log(`Supply UI: http://127.0.0.1:${server.address().port} — read-only ${path}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => { store.close(); process.exit(0); }));
