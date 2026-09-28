import { parseBlockHeight } from '../src/bitcoin-node.js';
import { openHistory } from '../src/history-audit.js';
const [path,heightArg]=process.argv.slice(2);
if (!path || heightArg===undefined) throw new Error('Usage: node scripts/query-history.js DATABASE HEIGHT');
const height=parseBlockHeight(heightArg);
const store=openHistory(path);
try {
  const snapshot=store.snapshot(height);
  if (!snapshot) throw new Error(`Height ${height} has not been imported`);
  const event=store.db.prepare('SELECT detail_json FROM educational_events WHERE height=?').get(height);
  console.log(JSON.stringify({...snapshot,educationalDetail:event?JSON.parse(event.detail_json):null},null,2));
} finally { store.close(); }
