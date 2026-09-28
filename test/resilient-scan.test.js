import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scanWithRecovery,RECONNECT_DELAYS_MS} from '../src/resilient-scan.js';
import {ConnectionError} from '../src/connection-error.js';
import {chainFixture} from '../fixtures/chain.js';
import {auditHistory,openHistory} from '../src/history-audit.js';
const database=t=>{const dir=mkdtempSync(join(tmpdir(),'reconnect-scan-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return join(dir,'history.sqlite');};
const broken=()=>new ConnectionError('injected SSH disconnection');

test('recovery after a three-minute wait replays only the unfinished batch and preserves committed accounting',async t=>{
 const dbPath=database(t),f=chainFixture(6),events=[],waits=[],reads=[];
 let opened=0,closed=0;
 const result=await scanWithRecovery(0,5,2,{
  dbPath,storage:'lean',reader:async(h,o)=>{reads.push(h);return f.reader(h,o);},
  openSession:async()=>{
   const generation=++opened;
   return {runner:async args=>{
    if(generation===1 && args[0]==='getblockhash' && args[1]==='3')throw broken();
    return f.runner(args);
   },close:async()=>{closed++;}};
  },wait:async ms=>waits.push(ms),onProgress:e=>events.push(e),
 });
 assert.equal(result.status,'complete');assert.equal(result.imported,6);assert.equal(result.batches,3);
 assert.equal(opened,2);assert.equal(closed,2);assert.deepEqual(waits,[180000]);
 assert.deepEqual(reads,[0,1,2,3,2,3,4,5]);
 assert.equal(events.find(e=>e.event==='reconnect-scheduled').checkpoint.last_height,1);
 assert.equal(result.reconnectAttempts,1);assert.equal(result.recoveries,1);
 assert.equal(result.rpcFailures,1);assert.equal(result.retries,0);
 assert.equal(auditHistory(dbPath).blocks,6);
});

test('exactly seven reconnect attempts with three-minute waits, then failure',async t=>{
 const waits=[],events=[];let opened=0,closed=0;
 await assert.rejects(scanWithRecovery(0,1,2,{
  dbPath:database(t),storage:'lean',reader:chainFixture(2).reader,
  openSession:async()=>{opened++;return {runner:async()=>{throw broken();},close:async()=>{closed++;}};},
  wait:async ms=>waits.push(ms),onProgress:e=>events.push(e),
 }),/exhausted after 7/);
 assert.equal(opened,8);assert.equal(closed,8);
 assert.deepEqual(waits,Array(7).fill(180000));assert.deepEqual(waits,RECONNECT_DELAYS_MS);
 assert.ok(events.filter(e=>e.event==='reconnect-scheduled').every(e=>e.maxAttempts===7));
 assert.deepEqual(events.filter(e=>e.event==='reconnect-scheduled').map(e=>e.attempt),[1,2,3,4,5,6,7]);
});

test('opening failures are bounded; successful batches reset the next outage to attempt one',async t=>{
 const waits=[],events=[],f=chainFixture(6);let opened=0;
 const result=await scanWithRecovery(0,5,2,{
  dbPath:database(t),storage:'lean',reader:f.reader,
  openSession:async()=>{
   const generation=++opened;
   if(generation<=2)throw broken();
   return {runner:async args=>{
    if(generation===3 && args[0]==='getblockhash' && args[1]==='3')throw broken();
    return f.runner(args);
   },close:async()=>{}};
  },wait:async ms=>waits.push(ms),onProgress:e=>events.push(e),
 });
 assert.deepEqual(waits,[180000,180000,180000]);assert.equal(result.imported,6);
 assert.equal(result.recoveries,2);
 assert.deepEqual(events.filter(e=>e.event==='reconnect-scheduled').map(e=>e.attempt),[1,2,1]);
});

test('a session that answers readiness RPCs but fails before a commit cannot reset the budget',async t=>{
 const f=chainFixture(2),waits=[];let opened=0;
 await assert.rejects(scanWithRecovery(0,1,2,{
  dbPath:database(t),storage:'lean',reader:async()=>{throw broken();},
  openSession:async()=>{opened++;return {runner:f.runner,close:async()=>{}};},wait:async ms=>waits.push(ms),
 }),/exhausted/);
 assert.equal(opened,8);assert.deepEqual(waits,Array(7).fill(180000));
});

test('accounting and changed-chain errors never trigger reconnection',async t=>{
 for(const type of ['accounting','chain']){
  const f=chainFixture(4),dbPath=database(t),waits=[];let opened=0;
  if(type==='accounting')f.blocks[1].historicalSupply.utxoSupplySats='1';
  else {const store=await import('../src/history-store.js');const db=new store.HistoryStore(dbPath,0);db.commitBatch(f.blocks.slice(0,2),'checked');db.close();}
  await assert.rejects(scanWithRecovery(0,3,2,{
   dbPath,storage:'lean',reader:f.reader,
   openSession:async()=>{opened++;return {runner:async args=>type==='chain' && args[0]==='getblockhash'?'f'.repeat(64):f.runner(args),close:async()=>{}};},
   wait:async ms=>waits.push(ms),
  }),type==='chain'?/Reorganization/:/supply identity/);
  assert.equal(opened,1);assert.deepEqual(waits,[]);
 }
});

test('Ctrl-C during the recovery delay cancels future connection attempts',async t=>{
 const controller=new AbortController();let opened=0;
 const result=await scanWithRecovery(0,1,2,{
  dbPath:database(t),storage:'lean',signal:controller.signal,
  openSession:async()=>{opened++;throw broken();},
  onProgress:e=>{if(e.event==='reconnect-wait')controller.abort();},
 });
 assert.equal(result.status,'interrupted');assert.equal(opened,1);
});

test('max-batches remains a command-wide limit across reconnects',async t=>{
 const f=chainFixture(8),dbPath=database(t);let opened=0;
 const result=await scanWithRecovery(0,7,2,{
  dbPath,storage:'lean',maxBatches:2,reader:f.reader,
  openSession:async()=>{const n=++opened;return {runner:async args=>{
   if(n===1 && args[0]==='getblockhash' && args[1]==='3')throw broken();return f.runner(args);
  },close:async()=>{}};},wait:async()=>{},
 });
 assert.equal(result.status,'batch-limit');assert.equal(result.batches,2);assert.equal(result.imported,4);
 const store=openHistory(dbPath);try{assert.equal(store.state().last_height,3);}finally{store.close();}
});

test('cancelling an in-flight scan preserves its last checkpoint without reconnecting',async t=>{
 const f=chainFixture(4),dbPath=database(t),controller=new AbortController();let closed=0;
 const result=await scanWithRecovery(0,3,2,{
  dbPath,storage:'lean',signal:controller.signal,reader:f.reader,
  openSession:async()=>({runner:async args=>{
   if(args[0]==='getblockhash' && args[1]==='3'){
    return new Promise((resolve,reject)=>{
     controller.signal.addEventListener('abort',()=>reject(controller.signal.reason),{once:true});
     setImmediate(()=>controller.abort());
    });
   }
   return f.runner(args);
  },close:async()=>{closed++;}}),
 });
 assert.equal(result.status,'interrupted');assert.equal(result.checkpoint.last_height,1);
 assert.equal(result.imported,2);assert.equal(result.reconnectAttempts,0);assert.equal(closed,1);
 assert.equal(auditHistory(dbPath).blocks,2);
});

test('per-block node-not-ready receives seven three-minute retries and preserves the prior checkpoint',async t=>{
 const f=chainFixture(4),dbPath=database(t),waits=[],events=[];let opened=0,failedReads=0;
 await assert.rejects(scanWithRecovery(0,3,2,{
  dbPath,storage:'lean',
  openSession:async()=>{opened++;return {runner:f.runner,close:async()=>{}};},
  reader:async(h,o)=>{const b=await f.reader(h,o);if(h===3){failedReads++;b.historicalSupply={available:false,reason:'node-not-ready'};}return b;},
  readinessWait:async ms=>waits.push(ms),onProgress:e=>events.push(e),
 }),/node-not-ready/);
 assert.equal(opened,1);assert.equal(failedReads,8);assert.deepEqual(waits,Array(7).fill(180000));
 assert.deepEqual(events.filter(e=>e.event==='readiness-retry').map(e=>e.attempt),[1,2,3,4,5,6,7]);
 assert.ok(events.filter(e=>e.event==='readiness-retry').every(e=>e.maxAttempts===7));
 assert.equal(auditHistory(dbPath).lastHeight,1);
});

test('readiness recovery resets after a committed batch and stays on the same connection',async t=>{
 const f=chainFixture(4),events=[],waits=[],counts=new Map();let opened=0;
 const result=await scanWithRecovery(0,3,2,{
  dbPath:database(t),storage:'lean',
  openSession:async()=>{opened++;return {runner:f.runner,close:async()=>{}};},
  reader:async(h,o)=>{const b=await f.reader(h,o);const n=(counts.get(h)??0)+1;counts.set(h,n);
   if((h===1 || h===3) && n<=3)b.historicalSupply={available:false,reason:'coinstatsindex-not-ready'};
   return b;
  },readinessWait:async ms=>waits.push(ms),onProgress:e=>events.push(e),
 });
 assert.equal(result.status,'complete');assert.equal(result.readinessRetries,6);assert.equal(opened,1);
 assert.deepEqual(waits,Array(6).fill(180000));
 assert.deepEqual(events.filter(e=>e.event==='readiness-retry').map(e=>e.attempt),[1,2,3,1,2,3]);
});

test('node startup RPC errors use readiness policy rather than short generic retries',async t=>{
 const f=chainFixture(2),waits=[];let calls=0;
 const result=await scanWithRecovery(0,1,2,{
  dbPath:database(t),storage:'lean',reader:f.reader,
  openSession:async()=>({runner:async args=>{if(args[0]==='getblockchaininfo' && calls++<3){const e=new Error('Loading block index');e.code=-28;e.retryable=true;throw e;}return f.runner(args);},close:async()=>{}}),
  readinessWait:async ms=>waits.push(ms),
 });
 assert.equal(result.readinessRetries,3);assert.equal(result.retries,0);assert.deepEqual(waits,Array(3).fill(180000));
});

test('Ctrl-C cancels a readiness wait without reconnecting or committing the pending batch',async t=>{
 const f=chainFixture(2),controller=new AbortController(),dbPath=database(t);
 const result=await scanWithRecovery(0,1,2,{
  dbPath,storage:'lean',signal:controller.signal,
  openSession:async()=>({runner:f.runner,close:async()=>{}}),
  reader:async()=>({historicalSupply:{available:false,reason:'node-not-ready'}}),
  onProgress:e=>{if(e.event==='readiness-wait')controller.abort();},
 });
 assert.equal(result.status,'interrupted');assert.equal(result.reconnectAttempts,0);
 assert.equal(auditHistory(dbPath).blocks,0);
});

test('concurrent node-startup failures share a readiness wait rather than spending multiple attempts',async t=>{
 const f=chainFixture(2),waits=[],failed=new Set();
 const result=await scanWithRecovery(0,1,2,{
  dbPath:database(t),storage:'lean',reader:f.reader,
  openSession:async()=>({runner:async args=>{
   if(['getblockchaininfo','getindexinfo'].includes(args[0]) && !failed.has(args[0])){
    failed.add(args[0]);const e=new Error('warming up');e.code=-28;throw e;
   }return f.runner(args);
  },close:async()=>{}}),
  readinessWait:async ms=>{waits.push(ms);await new Promise(resolve=>setImmediate(resolve));},
 });
 assert.equal(result.status,'complete');assert.equal(result.readinessRetries,1);
 assert.deepEqual(waits,[180000]);
});

test('a fatal parallel RPC error cancels an outstanding readiness wait',async t=>{
 const f=chainFixture(2);let cancelled=false;
 await assert.rejects(scanWithRecovery(0,1,2,{
  dbPath:database(t),storage:'lean',reader:f.reader,
  openSession:async()=>({runner:async args=>{
   if(args[0]==='getblockchaininfo'){const e=new Error('warming up');e.code=-28;throw e;}
   throw new Error('fatal invalid RPC result');
  },close:async()=>{}}),
  readinessWait:async(ms,signal)=>new Promise((resolve,reject)=>{
   if(signal.aborted){cancelled=true;reject(signal.reason);return;}
   signal.addEventListener('abort',()=>{cancelled=true;reject(signal.reason);},{once:true});
  }),
 }),/fatal invalid RPC result/);
 assert.equal(cancelled,true);
});

test('omitted end pins the node tip across reconnects; a later command extends to the new tip',async t=>{
 const f=chainFixture(8),dbPath=database(t),events=[];let opened=0,tip=3;
 const openSession=async()=>{
  const generation=++opened;
  return {runner:async args=>{
   if(args[0]==='getblockchaininfo')return {...await f.runner(args),blocks:tip,headers:tip};
   if(generation===1 && args[0]==='getblockhash' && args[1]==='1'){tip=7;throw broken();}
   return f.runner(args);
  },close:async()=>{}};
 };
 const result=await scanWithRecovery(0,undefined,2,{
  dbPath,storage:'lean',reader:f.reader,openSession,wait:async()=>{},onProgress:e=>events.push(e),
 });
 assert.equal(result.endHeight,3);assert.equal(result.checkpoint.last_height,3);assert.equal(result.imported,4);
 assert.deepEqual(events.filter(e=>e.event==='scan-target').map(e=>e.endHeight),[3]);
 const next=await scanWithRecovery(0,undefined,2,{dbPath,storage:'lean',reader:f.reader,openSession});
 assert.equal(next.endHeight,7);assert.equal(next.imported,4);assert.equal(auditHistory(dbPath).blocks,8);
 const complete=await scanWithRecovery(0,undefined,2,{dbPath,storage:'lean',reader:f.reader,openSession});
 assert.equal(complete.imported,0);assert.equal(complete.status,'complete');
});

test('automatic endpoint waits for node readiness and respects an explicit end',async t=>{
 const f=chainFixture(8),waits=[],events=[];let chainCalls=0;
 const openSession=async()=>({runner:async args=>{
  if(args[0]==='getblockchaininfo')return {...await f.runner(args),blocks:3,headers:++chainCalls===1?4:3};
  return f.runner(args);
 },close:async()=>{}});
 const result=await scanWithRecovery(0,undefined,2,{
  dbPath:database(t),storage:'lean',reader:f.reader,openSession,
  readinessWait:async ms=>waits.push(ms),onProgress:e=>events.push(e),
 });
 assert.equal(result.endHeight,3);assert.deepEqual(waits,[180000]);
 assert.equal(events.filter(e=>e.event==='scan-target').length,1);
 const explicit=await scanWithRecovery(0,1,2,{dbPath:database(t),storage:'lean',reader:f.reader,openSession});
 assert.equal(explicit.endHeight,1);assert.equal(explicit.imported,2);
});
