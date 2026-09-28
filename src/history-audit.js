import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { HistoryStore } from './history-store.js';
export function openHistory(path) {
  const db = new DatabaseSync(path,{readOnly:true});
  let start;
  try { start=db.prepare('SELECT start_height FROM sync_state WHERE id=1').get().start_height; }
  finally { db.close(); }
  return new HistoryStore(path,start,{readOnly:true});
}
export function auditHistory(path) {
  const store=openHistory(path);
  try {
    store.db.exec('BEGIN');
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
    const state=store.state();
    let count=0,last=null;
    for (const {height} of store.db.prepare('SELECT height FROM history ORDER BY height').iterate()) {
      assert.equal(height,state.start_height+count);
      const snapshot=store.snapshot(height);
      for (const value of Object.values(snapshot.blockExclusions)) assert.ok(BigInt(value)>=0n,'Negative category delta');
      if (snapshot.completeHistory) assert.equal(Object.values(snapshot.bar).reduce((a,b)=>a+BigInt(b),0n),2100000000000000n);
      else assert.equal(snapshot.bar,null);
      last=snapshot; count++;
    }
    assert.equal(count,state.last_height===null?0:state.last_height-state.start_height+1);
    assert.equal(last?.hash ?? null,state.last_hash);
    const active=store.db.prepare("SELECT COALESCE(SUM(value_sats),0) AS value FROM active_outputs WHERE category='proven-impossible-utxo'");
    active.setReadBigInts(true);
    assert.equal(active.get().value.toString(),last?.rangeTrackedImpossibleUtxoSats ?? '0');
    let events=0;
    for (const row of store.db.prepare('SELECT * FROM educational_events').iterate()) {
      const detail=JSON.parse(row.detail_json);
      assert.equal(detail.height,row.height);
      assert.equal(detail.hash,store.blockHash(row.height));
      events++;
    }
    store.db.exec('COMMIT');
    return {path,integrity:'ok',blocks:count,startHeight:state.start_height,lastHeight:state.last_height,
      lastHash:state.last_hash,completeHistory:last?.completeHistory ?? false,educationalEvents:events,
      activeOutputs:store.db.prepare('SELECT COUNT(*) AS n FROM active_outputs').get().n};
  } finally { store.close(); }
}
