import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openSync,closeSync,statSync } from 'node:fs';
import { HistoryStore } from '../src/history-store.js';
import { auditHistory } from '../src/history-audit.js';
const [source,destination]=process.argv.slice(2);
if (!source || !destination) throw new Error('Usage: node scripts/copy-history.js AUDIT_DATABASE NEW_HISTORY_DATABASE');
const db=new DatabaseSync(source,{readOnly:true});
let store;
try {
  db.exec('BEGIN');
  if (![1,2].includes(db.prepare('PRAGMA user_version').get().user_version)) throw new Error('Expected audit database schema 1 or 2');
  const state=db.prepare('SELECT * FROM sync_state WHERE id=1').get();
  closeSync(openSync(destination,'wx'));
  store=new HistoryStore(destination,state.start_height);
  const outputs=db.prepare('SELECT * FROM classified_outputs WHERE creation_height=?');
  const spends=db.prepare('SELECT txid,vout,creation_height AS creationHeight FROM classified_outputs WHERE spent_height=?');
  const snapshots=db.prepare('SELECT snapshot_json FROM supply_snapshots WHERE height=?');
  const moneyFields=['utxoSupplySats','utxoCount','cumulativeExcludedSats','blockExclusions','scheduledSubsidySats',
    'remainingScheduledSubsidySats','subsidyRoundingGapSats','rangeExclusions','rangeTrackedImpossibleUtxoSats',
    'completeHistory','cumulativeExclusionBreakdown','cumulativeProvenImpossibleUtxoSats','createdSupplySats','bar'];
  outputs.setReadBigInts(true);
  for (const row of db.prepare('SELECT height,record_json FROM blocks ORDER BY height').iterate()) {
    const block=JSON.parse(row.record_json);
    const detail=outputs.all(row.height).map(o=>({txid:o.txid,vout:Number(o.vout),valueSats:o.value_sats.toString(),
      scriptHex:o.script_hex,category:o.category,reason:o.reason}));
    block.classifiedOutputs=detail.filter(o=>o.category!=='bip30-original');
    block.bip30Originals=detail.filter(o=>o.category==='bip30-original');
    block.spentOutpoints=spends.all(row.height);
    store.commitBatch([block],state.last_readiness_check);
    const expected=JSON.parse(snapshots.get(row.height).snapshot_json);
    const actual=store.snapshot(row.height);
    for (const key of moneyFields) assert.deepEqual(actual[key],expected[key],`Height ${row.height}, field ${key}`);
    assert.equal(actual.hash,expected.hash);
  }
  assert.equal(store.state().last_hash,state.last_hash);
  db.exec('COMMIT');
} finally { store?.close(); db.close(); }
const audit=auditHistory(destination);
console.log(JSON.stringify({...audit,sourceBytes:statSync(source).size,historyBytes:statSync(destination).size}));
