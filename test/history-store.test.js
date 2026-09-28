import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chainFixture} from '../fixtures/chain.js';
import {HistoryStore} from '../src/history-store.js';
import {SupplyStore} from '../src/supply-store.js';
import {scanRange} from '../src/importer.js';
import {auditHistory} from '../src/history-audit.js';
const database=t=>{const d=mkdtempSync(join(tmpdir(),'lean-history-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return join(d,'history.sqlite');};
const fields=['utxoSupplySats','utxoCount','cumulativeExcludedSats','blockExclusions','scheduledSubsidySats',
 'remainingScheduledSubsidySats','subsidyRoundingGapSats','rangeExclusions','rangeTrackedImpossibleUtxoSats',
 'completeHistory','cumulativeExclusionBreakdown','cumulativeProvenImpossibleUtxoSats','createdSupplySats','bar'];

test('lean history matches audit accounting at every height across resume and lifetimes',async t=>{
 const path=database(t);
 const f=chainFixture(8,{1:{script:3n,impossible:7n},2:{original:true},3:{unclaimed:2n},
  4:{spends:[{txid:'0'.repeat(63)+'1',vout:0,creationHeight:1}]},5:{overwrite:2}});
 const old=new SupplyStore(':memory:',0);
 try {
  old.commitBatch(f.blocks,'checked');
  const first=await scanRange(0,7,2,{...f,dbPath:path,storage:'lean',maxBatches:1});
  assert.equal(first.checkpoint.last_height,1);
  await scanRange(0,7,3,{...f,dbPath:path,storage:'lean'});
  assert.equal((await scanRange(0,7,3,{...f,dbPath:path,storage:'lean'})).imported,0);
  const lean=new HistoryStore(path,0,{readOnly:true});
  try {
   for(let h=0;h<8;h++) for(const key of fields) assert.deepEqual(lean.snapshot(h)[key],old.snapshot(h)[key],`${h}: ${key}`);
   assert.equal(lean.db.prepare('SELECT COUNT(*) AS n FROM active_outputs').get().n,0);
   assert.deepEqual(lean.db.prepare('SELECT height FROM educational_events ORDER BY height').all().map(r=>r.height),[0,2,3,5]);
   assert.equal(lean.snapshot(1).bar.provenImpossibleUtxoSats,'7');
   assert.equal(lean.snapshot(4).bar.provenImpossibleUtxoSats,'0');
   assert.equal(lean.snapshot(99),null);
  } finally {lean.close();}
  assert.equal(auditHistory(path).blocks,8);
 } finally {old.close();}
});

test('partial history retains exact indexed totals but never invents cumulative layers',async t=>{
 const path=database(t);const f=chainFixture(8,{1:{script:3n},5:{script:2n,impossible:7n}});
 await scanRange(4,7,2,{...f,dbPath:path,storage:'lean'});
 const lean=new HistoryStore(path,4);
 try {
  const s=lean.snapshot(7);
  assert.equal(s.cumulativeExcludedSats,'5000000005');
  assert.equal(s.rangeExclusions.scriptsSats,'2');
  assert.equal(s.rangeTrackedImpossibleUtxoSats,'7');
  for(const key of ['bar','createdSupplySats','cumulativeExclusionBreakdown','cumulativeProvenImpossibleUtxoSats']) assert.equal(s[key],null);
 } finally {lean.close();}
 assert.equal(auditHistory(path).completeHistory,false);
});

test('failed lean batches restore totals, active outputs, evidence and checkpoint together',t=>{
 const path=database(t); const lean=new HistoryStore(path,0);
 const f=chainFixture(4,{1:{impossible:7n},2:{spends:[{txid:'0'.repeat(63)+'1',vout:0,creationHeight:1}],unclaimed:2n}});
 try {
  lean.commitBatch(f.blocks.slice(0,2),'checked');
  f.blocks[3].historicalSupply.utxoSupplySats='1';
  assert.throws(()=>lean.commitBatch(f.blocks.slice(2),'checked'),/supply identity/);
  assert.equal(lean.state().last_height,1);
  assert.equal(lean.impossible.get().value,7n);
  assert.equal(lean.snapshot(2),null);
  assert.equal(lean.db.prepare('SELECT COUNT(*) AS n FROM educational_events').get().n,1);
 }finally{lean.close();}
});

test('zero-valued and Core-excluded output ledgers do not grow lean storage',t=>{
 const path=database(t);const lean=new HistoryStore(path,0);const f=chainFixture(2);
 for(let n=0;n<20000;n++) f.blocks[1].classifiedOutputs.push({txid:'a'.repeat(64),vout:n,valueSats:'0',scriptHex:'6a',category:'core-excluded',reason:'op-return'});
 f.blocks[1].classifiedOutputs.push({txid:'b'.repeat(64),vout:0,valueSats:'0',scriptHex:'00',category:'proven-impossible-utxo',reason:'script-evaluates-to-false'});
 try {lean.commitBatch(f.blocks,'checked');assert.equal(lean.db.prepare('SELECT COUNT(*) AS n FROM active_outputs').get().n,0);}
 finally{lean.close();}
 assert.ok(statSync(path).size<65536);
});

test('lean scan stops safely on a changed checkpoint and rejects incompatible database formats',async t=>{
 const path=database(t);const f=chainFixture(4);
 await scanRange(0,1,2,{...f,dbPath:path,storage:'lean'});
 const fork=async args=>args[0]==='getblockhash'?'f'.repeat(64):f.runner(args);
 await assert.rejects(scanRange(0,3,2,{...f,runner:fork,dbPath:path,storage:'lean'}),/Reorganization/);
 assert.equal(auditHistory(path).blocks,2);
 assert.throws(()=>new SupplyStore(path,0),/Unsupported database version/);
 await assert.rejects(scanRange(0,3,2,{...f,dbPath:path,storage:'lean',reorgPolicy:'rollback'}),/require reorgPolicy=stop/);
});

test('lean audit detects native total corruption',async t=>{
 const path=database(t);await scanRange(0,3,2,{...chainFixture(4),dbPath:path,storage:'lean'});
 const lean=new HistoryStore(path,0);
 lean.db.exec('UPDATE history SET utxo_sats=utxo_sats+1 WHERE height=2');lean.close();
 assert.throws(()=>auditHistory(path),/supply identity/);
});

test('lean history preserves BIP30 creation-to-overwrite timing and all four event details',async()=>{
 const {fixture}=await import('../fixtures/indexed-chain.js');
 const {readBlock}=await import('../src/bitcoin-node.js');
 const lean=new HistoryStore(':memory:',91721);
 try{
  for(let h=91721;h<=91881;h++) lean.commitBatch([await readBlock(h,{runner:fixture(h).runner,includeOutputDetails:true})],'checked');
  for(const [h,bip,utxo] of [[91722,'0','458610000000000'],[91812,'0','459060000000000'],
   [91842,'5000000000','459205000000000'],[91880,'10000000000','459390000000000']]){
   assert.equal(lean.snapshot(h).rangeExclusions.bip30Sats,bip);
   assert.equal(lean.snapshot(h).utxoSupplySats,utxo);
  }
  assert.equal(lean.db.prepare('SELECT COUNT(*) AS n FROM active_outputs').get().n,0);
  const events=lean.db.prepare('SELECT * FROM educational_events ORDER BY height').all();
  assert.deepEqual(events.map(r=>r.height),[91722,91812,91842,91880]);
  assert.equal(JSON.parse(events[0].detail_json).historicalSupply.rawCore.blockExclusions.bip30Sats,'5000000000');
 }finally{lean.close();}
});

test('educational examples are bounded while every unclaimed reward remains in historical totals',()=>{
 const f=chainFixture(40,Object.fromEntries(Array.from({length:39},(_,i)=>[i+1,{unclaimed:1n}])));
 const lean=new HistoryStore(':memory:',0);
 try{
  lean.commitBatch(f.blocks,'checked');
  assert.equal(lean.snapshot(39).bar.pastUnclaimedRewardsSats,'39');
  assert.equal(lean.db.prepare('SELECT COUNT(*) AS n FROM educational_events').get().n,17);
 }finally{lean.close();}
});
