import { RECOVERY_DELAYS_MS, waitForRecovery } from './recovery-policy.js';
import { scanRange } from './importer.js';
import { openRpcSession } from './rpc-session.js';
import { openSshSession } from './ssh-session.js';

export const RECONNECT_DELAYS_MS = RECOVERY_DELAYS_MS;
const counterKeys = ['rpcCalls','rpcFailures','retries','readinessRetries'];
const waitWithProgress = (ms,signal,emit) => waitForRecovery(ms,signal,emit,'reconnect-wait');

/** Restart a failed transport and scan from the atomic SQLite checkpoint. */
export async function scanWithRecovery(start,end,batchSize,options={}) {
  const transport=options.transport ?? 'rpc';
  if (!['rpc','cli'].includes(transport)) throw new Error('Invalid transport');
  const open=options.openSession ?? (transport==='rpc'?openRpcSession:openSshSession);
  const emit=event=>options.onProgress?.(event);
  const wait=options.wait ?? waitWithProgress;
  const started=Date.now();
  const totals=Object.fromEntries(counterKeys.map(k=>[k,0]));
  const transportMetrics={calls:0,batches:0,rpcBytes:0,receivedBytes:0};
  let attempts=0,reconnectAttempts=0,recoveries=0,imported=0,batches=0;
  let checkpoint=null;
  let targetHeight=end;
  const interrupted=()=>({status:'interrupted',endHeight:targetHeight,imported,batches,...totals,checkpoint,reconnectAttempts,recoveries});
  for (;;) {
    let session, result, failure;
    let attemptCounters={};
    try {
      options.signal?.throwIfAborted();
      session=await open({...options,signal:options.signal});
      options.signal?.throwIfAborted();
      result=await scanRange(start,targetHeight,batchSize,{
        ...options,runner:session.runner,
        maxBatches:options.maxBatches===undefined ? undefined : options.maxBatches-batches,
        onProgress:event=>{
          if(event.event==='scan-target') targetHeight=event.endHeight;
          for(const k of counterKeys) if(event[k]!==undefined) attemptCounters[k]=event[k];
          if(event.event==='batch-committed') {
            imported+=event.through-event.from+1; batches++;
            if(attempts>0) {
              recoveries++;
              emit({event:'connection-recovered',attempt:attempts,checkpoint:event.through,
                message:'A batch committed successfully; reconnect budget reset'});
              attempts=0;
            }
          }
          // A recoverable transport failure is reported by the supervisor below.
          if(event.event==='failed') return;
          const elapsedSeconds=(Date.now()-started)/1000;
          emit({...event,
            ...Object.fromEntries(counterKeys.filter(k=>event[k]!==undefined).map(k=>[k,totals[k]+event[k]])),
            ...(event.event==='batch-committed'?{imported,batches,elapsedSeconds,
              blocksPerSecond:imported/Math.max(elapsedSeconds,0.001)}:{})});
        },
      });
      checkpoint=result.checkpoint;
      for(const k of counterKeys) attemptCounters[k]=result[k] ?? 0;
    } catch(error) {
      failure=error;
      checkpoint=error.checkpoint ?? checkpoint;
    } finally {
      for(const k of counterKeys) totals[k]+=attemptCounters[k] ?? 0;
      if(session) {
        for(const k of Object.keys(transportMetrics)) transportMetrics[k]+=session.metrics?.[k] ?? 0;
        await session.close().catch(()=>emit({event:'transport-cleanup-warning',message:'Old session cleanup failed'}));
      }
    }
    if(options.signal?.aborted || result?.status==='interrupted') return interrupted();
    if(!failure) {
      if(attempts>0 && result.status==='complete') {
        recoveries++;
        emit({event:'connection-recovered',attempt:attempts,checkpoint:checkpoint.last_height,
          message:'Completed checkpoint verified; reconnect budget reset'});
      }
      return {...result,imported,batches,...totals,reconnectAttempts,recoveries,transport,transportMetrics,
        elapsedSeconds:(Date.now()-started)/1000};
    }
    if(failure.connectionFailure!==true) {
      emit({event:'failed',message:failure.message,checkpoint});
      throw failure;
    }
    if(attempts===RECONNECT_DELAYS_MS.length) {
      const error=new Error(`SSH/RPC recovery exhausted after ${RECONNECT_DELAYS_MS.length} reconnection attempts; rerun to resume from the saved checkpoint`, {cause:failure});
      error.checkpoint=checkpoint;
      emit({event:'reconnect-exhausted',attempts,checkpoint,message:failure.message});
      throw error;
    }
    const delayMs=RECONNECT_DELAYS_MS[attempts++];
    reconnectAttempts++;
    emit({event:'reconnect-scheduled',attempt:attempts,maxAttempts:RECONNECT_DELAYS_MS.length,delayMs,checkpoint,message:failure.message});
    try { await wait(delayMs,options.signal,emit); }
    catch(error) { if(options.signal?.aborted) return interrupted(); throw error; }
  }
}
