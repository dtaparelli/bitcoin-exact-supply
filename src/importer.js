import { RECOVERY_DELAYS_MS, waitForRecovery } from "./recovery-policy.js";
import { setTimeout as delay } from "node:timers/promises";
import { parseBlockHeight, readBlock, runBitcoinCli } from "./bitcoin-node.js";
import { HistoryStore } from "./history-store.js";
import { SupplyStore } from "./supply-store.js";

function check(condition, message) { if (!condition) throw new Error(message); }
class ReadinessError extends Error {}

/** A resumable contiguous scan with bounded common-ancestor recovery. */
export async function scanRange(startHeight, endHeight, batchSize = 10, options = {}) {
  const start = parseBlockHeight(startHeight);
  let end = endHeight === undefined ? undefined : parseBlockHeight(endHeight);
  check(end === undefined || end >= start, "End height must be at least the start height");
  check(Number.isSafeInteger(batchSize) && batchSize > 0 && batchSize <= 100, "Batch size must be between 1 and 100");
  check(typeof options.dbPath === "string" && options.dbPath.length > 0, "dbPath is required");
  const maxBatches = options.maxBatches ?? Infinity;
  check(maxBatches === Infinity || (Number.isSafeInteger(maxBatches) && maxBatches > 0), "Invalid maxBatches");
  const maxRetries = options.maxRetries ?? 2;
  check(Number.isSafeInteger(maxRetries) && maxRetries >= 0 && maxRetries <= 5, "Invalid maxRetries");
  const storage = options.storage ?? "audit";
  check(["audit", "lean"].includes(storage), "Invalid storage format");
  const reorgPolicy = options.reorgPolicy ?? (storage === "lean" ? "stop" : "rollback");
  check(storage !== "lean" || reorgPolicy === "stop", "Lean historical scans require reorgPolicy=stop");
  check(["rollback", "stop"].includes(reorgPolicy), "Invalid reorg policy");
  const maxReorgDepth = options.maxReorgDepth ?? 1000;
  check(Number.isSafeInteger(maxReorgDepth) && maxReorgDepth > 0, "Invalid maxReorgDepth");
  let reorgs = 0;
  let discardedBatches = 0;
  const store = new (storage === "lean" ? HistoryStore : SupplyStore)(options.dbPath, start);
  const retryController = new AbortController();
  const retrySignal = options.signal ? AbortSignal.any([options.signal, retryController.signal]) : retryController.signal;
  const transport = options.runner ?? runBitcoinCli;
  const reader = options.reader ?? readBlock;
  const started = Date.now();
  let imported = 0;
  let batches = 0;
  let rpcCalls = 0;
  let retries = 0;
  let rpcFailures = 0;
  let readinessRetries = 0;
  let readinessAttempts = 0;
  const emit = (event) => options.onProgress?.(event);
  const abort = () => retrySignal.throwIfAborted();
  let readinessPause = null;
  const pauseForReadiness = async error => {
    abort();
    if (readinessPause) return readinessPause;
    if (readinessAttempts >= RECOVERY_DELAYS_MS.length) {
      emit({event:"readiness-exhausted",attempts:readinessAttempts,message:error.message});
      throw error;
    }
    const delayMs = RECOVERY_DELAYS_MS[readinessAttempts++];
    readinessRetries++;
    emit({event:"readiness-retry",attempt:readinessAttempts,maxAttempts:RECOVERY_DELAYS_MS.length,
      delayMs,message:error.message});
    const wait = options.readinessWait ?? ((ms,signal,progress) => waitForRecovery(ms,signal,progress,"readiness-wait"));
    readinessPause = Promise.resolve().then(() => wait(delayMs,retrySignal,emit));
    try { await readinessPause; } finally { readinessPause = null; }
  };
  const waitForReady = async action => {
    for (;;) {
      abort();
      try { return await action(); }
      catch (error) {
        if (!(error instanceof ReadinessError)) throw error;
        await pauseForReadiness(error);
      }
    }
  };
  const runner = async (args, rpcOptions) => {
    for (let attempt = 0; ; attempt += 1) {
      abort();
      rpcCalls += 1;
      try { return await transport(args, rpcOptions); }
      catch (error) {
        rpcFailures += 1;
        if (error.code === -28) { await pauseForReadiness(error); continue; }
        if (error.retryable !== true || attempt >= maxRetries) throw error;
        retries += 1;
        const delayMs = (options.retryDelayMs ?? 500) * 2 ** attempt;
        emit({ event: "rpc-retry", method: args[0], attempt: attempt + 1, delayMs, message: error.message });
        await delay(delayMs, undefined, { signal: retrySignal });
      }
    }
  };
  const verifyStoredTip = async () => {
    const state = store.state();
    if (state.last_height === null) return state;
    const chain = await runner(["getblockchaininfo"]);
    check(chain.chain === "main", "Only mainnet is supported");
    if (chain.initialblockdownload !== false || chain.blocks !== chain.headers) {
      throw new ReadinessError("Node is not ready to verify stored chain");
    }
    if (state.last_height <= chain.blocks
      && await runner(["getblockhash", String(state.last_height)]) === state.last_hash) return state;
    check(reorgPolicy !== "stop", `Reorganization at stored height ${state.last_height}; import stopped without changing committed data`);
    check(reorgs < 3, "Repeated reorganizations; import stopped");
    let ancestor = Math.min(state.last_height - 1, chain.blocks);
    const floor = Math.max(state.start_height, state.last_height - maxReorgDepth);
    while (ancestor >= floor) {
      abort();
      if (await runner(["getblockhash", String(ancestor)]) === store.blockHash(ancestor)) break;
      ancestor--;
    }
    check(ancestor >= floor || (floor === state.start_height && state.start_height > 0
      && state.last_height - ancestor <= maxReorgDepth), "No common ancestor within rollback limit (or genesis mismatch)");
    // Recheck the chosen anchor immediately before the atomic mutation.
    if (ancestor >= state.start_height) check(await runner(["getblockhash", String(ancestor)]) === store.blockHash(ancestor),
      "Chain changed while finding rollback ancestor; retry the scan");
    abort();
    const recovery = store.rollbackTo(ancestor, state.last_hash);
    reorgs++;
    emit({ event: "reorg-rollback", ...recovery, oldHeight: state.last_height });
    return store.state();
  };
  try {
    abort();
    if (end === undefined) {
      end = await waitForReady(async () => {
        const chain = await runner(["getblockchaininfo"]);
        check(chain.chain === "main", "Only mainnet is supported");
        if (chain.initialblockdownload !== false || chain.blocks !== chain.headers) {
          throw new ReadinessError("Node is not ready to select the scan endpoint");
        }
        check(Number.isSafeInteger(chain.blocks) && chain.blocks >= 0, "Invalid node tip height");
        return chain.blocks;
      });
      check(end >= start, "End height must be at least the start height");
      emit({event:"scan-target",startHeight:start,endHeight:end,source:"node-tip",dbPath:options.dbPath});
    }
    let state = await waitForReady(verifyStoredTip);
    let next = state.last_height === null ? start : state.last_height + 1;
    while (next <= end && batches < maxBatches) {
      abort();
      await waitForReady(async () => {
        const [chain, indexes] = await Promise.all([
          runner(["getblockchaininfo"]), runner(["getindexinfo"]),
        ]);
        check(chain.chain === "main", "Only mainnet is supported");
        if (chain.initialblockdownload !== false || chain.blocks !== chain.headers) {
          throw new ReadinessError("Mainnet node is not ready; no batch written");
        }
        check(indexes.coinstatsindex, "Coin statistics index is missing");
        const index = indexes.coinstatsindex;
        if (index.synced !== true || index.best_block_height < end || chain.blocks < end) {
          throw new ReadinessError("Coin statistics index is not ready for the requested range; no batch written");
        }
      });
      const readinessCheckedAt = new Date().toISOString();
      state = await waitForReady(verifyStoredTip);
      next = state.last_height === null ? start : state.last_height + 1;
      if (next > end) break;
      const batchEnd = Math.min(end, next + batchSize - 1);
      const records = [];
      try {
        for (let height = next; height <= batchEnd; height += 1) {
          abort();
          const block = await waitForReady(async () => {
            const candidate = await reader(height, { ...options, runner, includeOutputDetails: true });
            if (!candidate.historicalSupply.available && ["coinstatsindex-not-ready", "node-not-ready"]
              .includes(candidate.historicalSupply.reason)) {
              throw new ReadinessError(`Historical supply unavailable at ${height}: ${candidate.historicalSupply.reason}`);
            }
            return candidate;
          });
          abort();
          check(block.height === height, "Reader returned the wrong block height");
          check(block.historicalSupply.available, `Historical supply unavailable at ${height}`);
          const parent = records.at(-1)?.hash ?? state.last_hash;
          if (parent !== null && block.previousHash !== parent) {
            const error = new Error(`Parent mismatch at ${height}; batch discarded`);
            error.reorganization = true;
            throw error;
          }
          records.push(block);
        }
      } catch (error) {
        if (error.reorganization !== true || reorgPolicy === "stop" || discardedBatches >= 3) throw error;
        discardedBatches++;
        emit({ event: "batch-discarded", from: next, through: batchEnd, reason: error.message });
        continue;
      }
      // The batch links to the previous checkpoint, and its final hash still
      // belongs to the canonical chain. A subsequent reorg is detected on resume.
      if (await runner(["getblockhash", String(batchEnd)]) !== records.at(-1).hash) {
        check(reorgPolicy !== "stop" && discardedBatches < 3,
          `Reorganization at batch end ${batchEnd}; batch discarded`);
        discardedBatches++;
        emit({ event: "batch-discarded", from: next, through: batchEnd, reason: "reorganization" });
        continue;
      }
      abort();
      store.commitBatch(records, readinessCheckedAt);
      if (readinessAttempts > 0) {
        emit({event:"readiness-recovered",attempts:readinessAttempts,checkpoint:batchEnd,
          message:"A batch committed successfully; readiness retry budget reset"});
        readinessAttempts = 0;
      }
      imported += records.length;
      batches += 1;
      next = batchEnd + 1;
      const elapsedSeconds = (Date.now() - started) / 1000;
      emit({ event: "batch-committed", from: records[0].height, through: batchEnd,
        hash: records.at(-1).hash, imported, remaining: Math.max(0, end - batchEnd),
        elapsedSeconds, blocksPerSecond: imported / Math.max(elapsedSeconds, 0.001), rpcCalls, rpcFailures, retries, readinessRetries });
    }
    return { status: next > end ? "complete" : "batch-limit", endHeight:end, imported, batches,
      rpcCalls, rpcFailures, retries, readinessRetries, reorgs, discardedBatches, elapsedSeconds: (Date.now() - started) / 1000, checkpoint: { ...store.state() } };
  } catch (error) {
    if (options.signal?.aborted) return { status: "interrupted", imported, batches,
      rpcCalls, rpcFailures, retries, readinessRetries, checkpoint: { ...store.state() } };
    error.checkpoint = { ...store.state() };
    emit({ event: "failed", message: error.message, checkpoint: store.state().last_height,
      rpcCalls, rpcFailures, retries, readinessRetries });
    throw error;
  } finally { retryController.abort(); store.close(); }
}
