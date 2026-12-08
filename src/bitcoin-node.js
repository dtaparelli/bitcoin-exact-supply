import { ConnectionError } from "./connection-error.js";
import { spawn } from "node:child_process";

const DEFAULT_SSH_TARGET = "your-node";
const SAFE_TARGET = /^[A-Za-z0-9_.@:-]+$/;
const SAFE_COMMAND = /^[A-Za-z0-9_./-]+$/;
const SATOSHIS_PER_BTC = 100_000_000n;

export const SCHEMA_VERSION = 2;
export const CLASSIFIER_VERSION = 1;
export const SUPPLY_CALCULATION_VERSION = 1;

const BIP30_CREATIONS = new Map([
  [91722, "00000000000271a2dc26e7667f8419f2e15416dc6955e5a6c6cdf3f2574dd08e"],
  [91812, "00000000000af0aed4792b1acee3d966af36cf5def14935db8de83d6f9306f2f"],
]);

const BIP30_OVERWRITES = new Map([
  [
    "91842:00000000000a4d0a398161ffc163c503763b1f4360639393e0e4c8e300e0caec",
    {
      txid: "d5d27987d2a3dfc724e359870c6644b40e497bdc0589a033220fe15429d88599",
      vout: 0,
      creationHeight: 91812,
      valueSats: "5000000000",
    },
  ],
  [
    "91880:00000000000743f190a18c5577a3c2d2a1f610ae9601ac046a38084ccb7cd721",
    {
      txid: "e3bf3d07d4b0375638d5f1db5255fe07ba2c4cb067cd81b84ee974b6585fb468",
      vout: 0,
      creationHeight: 91722,
      valueSats: "5000000000",
    },
  ],
]);

function requireSafe(value, pattern, label) {
  if (!pattern.test(value)) {
    throw new Error(`Unsafe ${label}: ${value}`);
  }
}

export function parseBlockHeight(value) {
  const height = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new TypeError("Block height must be a non-negative integer");
  }
  return height;
}

/** Preserve decimal tokens and unsafe integers instead of rounding them. */
export function parseBitcoinJson(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value !== "number" || !context?.source) return value;
    if (context.source.includes(".") || /e/i.test(context.source)) {
      return context.source;
    }
    if (!Number.isSafeInteger(value)) return context.source;
    return value;
  });
}

export function parseBitcoinCliOutput(text) {
  const output = text.trim();
  try {
    return parseBitcoinJson(output);
  } catch (error) {
    if (/^[0-9a-f]{64}$/.test(output)) return output;
    throw error;
  }
}

export function btcToSats(value) {
  const source = typeof value === "number" ? value.toFixed(8) : String(value);
  const match = /^(-?)(\d+)(?:\.(\d{1,8}))?$/.exec(source);
  if (!match) throw new TypeError(`Invalid BTC amount: ${value}`);

  const sign = match[1] === "-" ? -1n : 1n;
  const whole = BigInt(match[2]) * SATOSHIS_PER_BTC;
  const fraction = BigInt((match[3] ?? "").padEnd(8, "0") || "0");
  return sign * (whole + fraction);
}

function rpcIntegerToBigInt(value, field) {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return BigInt(value);
  }
  throw new TypeError(`${field} must be an exact integer`);
}

function requireEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label} mismatch: expected ${expected}, received ${actual}`);
  }
}

function outputRef(transaction, output, transactionIndex) {
  return {
    txid: transaction.txid,
    vout: output.n,
    transactionIndex,
    valueSats: btcToSats(output.value).toString(),
    scriptHex: output.scriptPubKey?.hex ?? "",
  };
}

/**
 * Conservative classifier version 1. It intentionally recognizes only cases
 * whose result is certain under the current rules.
 */
export function classifyOutput(transaction, output, context = {}) {
  const reference = outputRef(transaction, output, context.transactionIndex ?? 0);
  const byteLength = reference.scriptHex.length / 2;

  if (context.height === 0 && context.transactionIndex === 0) {
    return { ...reference, category: "genesis", reason: "genesis-coinbase" };
  }
  if (reference.scriptHex.startsWith("6a")) {
    return { ...reference, category: "core-excluded", reason: "op-return" };
  }
  if (byteLength > 10_000) {
    return { ...reference, category: "core-excluded", reason: "script-over-10000-bytes" };
  }
  if (reference.scriptHex === "00") {
    return {
      ...reference,
      category: "proven-impossible-utxo",
      reason: "script-evaluates-to-false",
    };
  }
  return null;
}

/**
 * Run bitcoin-cli on the full node through SSH.
 * SSH credentials stay with SSH; they are never passed to this application.
 */
export function runBitcoinCli(args, options = {}) {
  const target = options.target ?? process.env.BTC_SSH_TARGET ?? DEFAULT_SSH_TARGET;
  const bitcoinCli = options.bitcoinCli ?? process.env.BTC_CLI ?? "bitcoin-cli";

  requireSafe(target, SAFE_TARGET, "SSH target");
  requireSafe(bitcoinCli, SAFE_COMMAND, "bitcoin-cli command");

  for (const arg of args) {
    if (!/^[A-Za-z0-9_.:-]+$/.test(String(arg))) {
      throw new Error(`Unsafe bitcoin-cli argument: ${arg}`);
    }
  }

  // bitcoin-cli JSON-parses parameters accepting either a height or hash.
  // Keep the JSON string quotes through the remote shell. All caller arguments
  // above exclude shell metacharacters, including single quotes.
  const remoteArgs = args.map((arg, position) => {
    const value = String(arg);
    const hashOrHeight = (args[0] === "getblockstats" && position === 1)
      || (args[0] === "gettxoutsetinfo" && position === 2);
    const encoded = hashOrHeight && /^[0-9a-f]{64}$/.test(value) ? JSON.stringify(value) : value;
    return `'${encoded}'`;
  });
  const remoteCommand = [bitcoinCli, ...remoteArgs].join(" ");

  return new Promise((resolve, reject) => {
    const child = spawn(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
        ...(options.controlPath ? ["-o", `ControlPath=${options.controlPath}`] : []),
        target, remoteCommand],
      { stdio: ["inherit", "pipe", "pipe"], signal: options.signal },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", error => reject(options.signal?.aborted ? options.signal.reason : new ConnectionError("SSH could not start", {cause:error})));
    child.on("close", (code) => {
      if (code !== 0) {
        const error = code === 255 ? new ConnectionError("SSH connection failed (255)") : new Error(stderr.trim() || `SSH exited with status ${code}`);
        if (code !== 255) {
          error.retryable = /error code: -28\b/.test(stderr);
          if (error.retryable) error.code = -28;
        }
        reject(error);
        return;
      }

      try {
        resolve(parseBitcoinCliOutput(stdout));
      } catch (error) {
        reject(new Error(`bitcoin-cli returned invalid JSON: ${error.message}`));
      }
    });
  });
}

function summarizeClassifications(classifications) {
  const summary = {
    genesis: { count: 0, valueSats: 0n },
    coreExcluded: { count: 0, valueSats: 0n },
    provenImpossibleUtxo: { count: 0, valueSats: 0n },
  };

  for (const classification of classifications) {
    const value = BigInt(classification.valueSats);
    if (classification.category === "genesis") {
      summary.genesis.count += 1;
      summary.genesis.valueSats += value;
    } else if (classification.category === "core-excluded") {
      summary.coreExcluded.count += 1;
      summary.coreExcluded.valueSats += value;
    } else if (classification.category === "proven-impossible-utxo") {
      summary.provenImpossibleUtxo.count += 1;
      summary.provenImpossibleUtxo.valueSats += value;
    }
  }

  return Object.fromEntries(Object.entries(summary).map(([key, value]) => [key, {
    count: value.count,
    valueSats: value.valueSats.toString(),
  }]));
}

const HALVING_INTERVAL = 210_000;
const SUBSIDIES = Array.from({ length: 33 }, (_, era) => 5_000_000_000n >> BigInt(era));

export function remainingSubsidyEras(height) {
  const selected = parseBlockHeight(height);
  const currentEra = Math.floor(selected / HALVING_INTERVAL);
  return SUBSIDIES.slice(currentEra).map((subsidy, index) => {
    const start = (currentEra + index) * HALVING_INTERVAL;
    const last = start + HALVING_INTERVAL - 1;
    const blocks = last - Math.max(selected, start - 1);
    return { start, last, blocks, subsidySats: subsidy.toString(),
      remainingSats: (subsidy * BigInt(blocks)).toString() };
  });
}

export function scheduledSupplySats(height) {
  parseBlockHeight(height);
  let total = 0n;
  for (let era = 0; era < SUBSIDIES.length; era += 1) {
    const blocks = Math.min(HALVING_INTERVAL, Math.max(0, Number(height) + 1 - era * HALVING_INTERVAL));
    total += BigInt(blocks) * SUBSIDIES[era];
  }
  return total;
}

// Original outputs remain in historical chainstate until the actual overwrites.
function bip30PendingCount(height) {
  return Number(height >= 91722 && height < 91880)
    + Number(height >= 91812 && height < 91842);
}

function indexedSnapshot(response, height, hash) {
  requireEqual(response.height, height, "indexed height");
  requireEqual(response.bestblock, hash, "indexed hash");
  if (!Number.isSafeInteger(response.txouts) || response.txouts < 0) {
    throw new Error("Invalid indexed UTXO count");
  }
  const amount = (value) => {
    const result = btcToSats(value);
    if (result < 0n) throw new Error("Negative indexed amount");
    return result;
  };
  const categories = response.block_info.unspendables;
  const raw = {
    utxoCount: response.txouts,
    utxoSupplySats: amount(response.total_amount).toString(),
    cumulativeExcludedSats: amount(response.total_unspendable_amount).toString(),
    blockExcludedSats: amount(response.block_info.unspendable).toString(),
    blockExclusions: {
      genesisSats: amount(categories.genesis_block).toString(),
      bip30Sats: amount(categories.bip30).toString(),
      scriptsSats: amount(categories.scripts).toString(),
      unclaimedRewardsSats: amount(categories.unclaimed_rewards).toString(),
    },
  };
  requireEqual(BigInt(raw.utxoSupplySats) + BigInt(raw.cumulativeExcludedSats),
    scheduledSupplySats(height), "indexed cumulative supply");
  requireEqual(Object.values(raw.blockExclusions).reduce((sum, value) => sum + BigInt(value), 0n),
    BigInt(raw.blockExcludedSats), "indexed block exclusion sum");
  const expectedBip30 = BIP30_CREATIONS.get(height) === hash ? 5_000_000_000n : 0n;
  requireEqual(BigInt(raw.blockExclusions.bip30Sats), expectedBip30, "indexed BIP30 creation attribution");
  const countAdjustment = bip30PendingCount(height);
  const adjustment = BigInt(countAdjustment) * 5_000_000_000n;
  const excluded = BigInt(raw.cumulativeExcludedSats) - adjustment;
  if (excluded < 0n) throw new Error("BIP30 adjustment exceeds indexed exclusions");
  return {
    rawCore: raw,
    utxoCount: raw.utxoCount + countAdjustment,
    utxoSupplySats: (BigInt(raw.utxoSupplySats) + adjustment).toString(),
    cumulativeExcludedSats: excluded.toString(),
    bip30Adjustment: {
      utxoCount: countAdjustment,
      utxoSupplySats: adjustment.toString(),
      cumulativeExcludedSats: (-adjustment).toString(),
    },
  };
}

async function readHistoricalSupply(result, block, runner, options) {
  const [chain, indexes, network] = await Promise.all([
    runner(["getblockchaininfo"], options),
    runner(["getindexinfo"], options),
    runner(["getnetworkinfo"], options),
  ]);
  if (chain.chain !== "main") throw new Error("Supply accounting currently supports mainnet only");
  const index = indexes.coinstatsindex;
  const source = {
    coreVersion: network.version,
    chain: chain.chain,
    index: index ?? null,
    height: result.height,
    hash: result.hash,
  };
  let reason = null;
  if (!index) reason = "coinstatsindex-required";
  else if (index.synced !== true || !Number.isSafeInteger(index.best_block_height)
    || index.best_block_height < result.height) reason = "coinstatsindex-not-ready";
  else if (chain.initialblockdownload !== false || chain.blocks !== chain.headers) reason = "node-not-ready";
  if (reason) return { available: false, reason, utxoSupplySats: null, source };
  // The attribution correction is version-specific. New Core versions must be
  // checked against the live boundary fixtures before accepting their semantics.
  if (!Number.isSafeInteger(network.version) || network.version < 280000 || network.version >= 290000) {
    throw new Error("Indexed supply accounting is currently validated for Bitcoin Core 28.x only");
  }

  // Check all four canonical anchors wherever either side of a delta needs an
  // adjustment. Never apply this mainnet-specific policy to a different history.
  if (result.height >= 91722 && result.height <= 91880) {
    const anchors = [...BIP30_CREATIONS, ...[...BIP30_OVERWRITES.keys()].map((key) => {
      const [height, hash] = key.split(":");
      return [Number(height), hash];
    })];
    await Promise.all(anchors.map(async ([height, hash]) => {
      requireEqual(await runner(["getblockhash", String(height)], options), hash, "BIP30 canonical anchor");
    }));
  }
  const [raw, previousRaw] = await Promise.all([
    runner(["gettxoutsetinfo", "none", result.hash, "true"], options),
    result.height === 0 ? null
      : runner(["gettxoutsetinfo", "none", block.previousblockhash, "true"], options),
  ]);
  const snapshot = indexedSnapshot(raw, result.height, result.hash);
  const previous = previousRaw === null ? { utxoSupplySats: "0", cumulativeExcludedSats: "0", utxoCount: 0 }
    : indexedSnapshot(previousRaw, result.height - 1, block.previousblockhash);
  const exclusions = {
    genesisSats: result.blockClassifications.genesis.valueSats,
    bip30Sats: result.blockClassifications.bip30Overwritten.valueSats,
    scriptsSats: result.blockClassifications.coreExcluded.valueSats,
    unclaimedRewardsSats: result.unclaimedRewardSats,
  };
  for (const key of ["genesisSats", "scriptsSats", "unclaimedRewardsSats"]) {
    requireEqual(snapshot.rawCore.blockExclusions[key], exclusions[key], `indexed ${key}`);
  }
  const excluded = Object.values(exclusions).reduce((sum, value) => sum + BigInt(value), 0n);
  requireEqual(BigInt(snapshot.cumulativeExcludedSats) - BigInt(previous.cumulativeExcludedSats),
    excluded, "historical exclusion delta");
  requireEqual(BigInt(snapshot.utxoSupplySats) - BigInt(previous.utxoSupplySats),
    BigInt(result.allowedSubsidySats) - excluded, "historical UTXO value delta");
  requireEqual(snapshot.utxoCount - previous.utxoCount, result.utxoCountDelta.actual,
    "historical UTXO count delta");
  const scheduled = scheduledSupplySats(result.height);
  const ceiling = scheduledSupplySats(6_930_000);
  requireEqual(BigInt(snapshot.utxoSupplySats) + BigInt(snapshot.cumulativeExcludedSats),
    scheduled, "historical cumulative supply");
  return {
    available: true,
    calculationVersion: SUPPLY_CALCULATION_VERSION,
    convention: "utxo-at-selected-height",
    source,
    ...snapshot,
    scheduledSubsidySats: scheduled.toString(),
    remainingScheduledSubsidySats: (ceiling - scheduled).toString(),
    subsidyCeilingSats: ceiling.toString(),
    subsidyRoundingGapSats: (2_100_000_000_000_000n - ceiling).toString(),
    blockExcludedSats: excluded.toString(),
    blockExclusions: exclusions,
    // Core exposes the cumulative total, but only per-block category breakdowns.
    // The importer must accumulate those; the classifier also needs spend tracking.
    cumulativeExclusionBreakdown: null,
    cumulativeProvenImpossibleUtxoSats: null,
  };
}

/**
 * Read and independently validate one canonical block.
 * Historical cumulative supply remains unavailable without coinstatsindex.
 */
export async function readBlock(blockHeight, options = {}) {
  const requestedHeight = parseBlockHeight(blockHeight);
  const runner = options.runner ?? runBitcoinCli;
  const hash = await runner(["getblockhash", String(requestedHeight)], options);
  const [stats, block] = await Promise.all([
    runner(["getblockstats", hash], options),
    runner(["getblock", hash, "3"], options),
  ]);

  requireEqual(stats.height, requestedHeight, "getblockstats height");
  requireEqual(block.height, requestedHeight, "getblock height");
  requireEqual(stats.blockhash, hash, "getblockstats hash");
  requireEqual(block.hash, hash, "getblock hash");
  requireEqual(stats.txs, block.tx.length, "transaction count");

  const coinbase = block.tx[0];
  if (!coinbase?.vin?.[0]?.coinbase) {
    throw new Error("First transaction is not coinbase");
  }

  let inputCount = 0;
  let spentPrevoutCount = 0;
  let outputCount = 0;
  let nonCoinbaseOutputSats = 0n;
  let actualCoinbaseOutputSats = 0n;
  const classifications = [];
  const spentOutpoints = [];

  block.tx.forEach((transaction, transactionIndex) => {
    if (transactionIndex > 0) {
      inputCount += transaction.vin.length;
      for (const input of transaction.vin) {
        if (!input.prevout) {
          throw new Error(`Missing prevout data for ${transaction.txid}`);
        }
        spentPrevoutCount += 1;
        if (options.includeOutputDetails) spentOutpoints.push({
          txid: input.txid, vout: input.vout, creationHeight: input.prevout.height,
        });
      }
    }
    outputCount += transaction.vout.length;

    for (const output of transaction.vout) {
      const valueSats = btcToSats(output.value);
      if (transactionIndex === 0) actualCoinbaseOutputSats += valueSats;
      else nonCoinbaseOutputSats += valueSats;

      const classification = classifyOutput(transaction, output, {
        height: requestedHeight,
        transactionIndex,
      });
      if (classification) classifications.push(classification);
    }
  });

  requireEqual(stats.ins, inputCount, "non-coinbase input count");
  requireEqual(stats.outs, outputCount, "output count");

  const statsOutputSats = rpcIntegerToBigInt(stats.total_out, "total_out");
  requireEqual(statsOutputSats, nonCoinbaseOutputSats, "non-coinbase output value");

  const feeSats = rpcIntegerToBigInt(stats.totalfee, "totalfee");
  const subsidySats = rpcIntegerToBigInt(stats.subsidy, "subsidy");
  const allowedBlockRewardSats = subsidySats + feeSats;
  const unclaimedRewardSats = allowedBlockRewardSats - actualCoinbaseOutputSats;
  if (unclaimedRewardSats < 0n) {
    throw new Error("Coinbase outputs exceed the allowed block reward");
  }

  const classificationSummary = summarizeClassifications(classifications);
  const bip30Overwrite = BIP30_OVERWRITES.get(`${requestedHeight}:${hash}`) ?? null;
  classificationSummary.bip30Overwritten = {
    count: bip30Overwrite ? 1 : 0,
    valueSats: bip30Overwrite?.valueSats ?? "0",
  };
  if (requestedHeight !== 0) {
    const excludedOrOverwrittenCount = stats.utxo_increase - stats.utxo_increase_actual;
    const classifiedExcludedOrOverwrittenCount =
      classificationSummary.coreExcluded.count + classificationSummary.bip30Overwritten.count;
    requireEqual(
      excludedOrOverwrittenCount,
      classifiedExcludedOrOverwrittenCount,
      "excluded or BIP30-overwritten output count",
    );
  }

  const result = {
    schemaVersion: SCHEMA_VERSION,
    classifierVersion: CLASSIFIER_VERSION,
    height: requestedHeight,
    hash,
    previousHash: block.previousblockhash ?? null,
    time: block.time,
    timestamp: new Date(block.time * 1000).toISOString(),
    medianTime: block.mediantime,
    transactionCount: stats.txs,
    inputCountExCoinbase: inputCount,
    spentPrevoutCount,
    outputCountIncCoinbase: outputCount,
    inputValueExCoinbaseSats: (statsOutputSats + feeSats).toString(),
    outputValueIncCoinbaseSats: (nonCoinbaseOutputSats + actualCoinbaseOutputSats).toString(),
    nonCoinbaseOutputValueSats: nonCoinbaseOutputSats.toString(),
    feesSats: feeSats.toString(),
    allowedSubsidySats: subsidySats.toString(),
    allowedBlockRewardSats: allowedBlockRewardSats.toString(),
    actualCoinbaseOutputSats: actualCoinbaseOutputSats.toString(),
    unclaimedRewardSats: unclaimedRewardSats.toString(),
    utxoCountDelta: {
      includingCoreExcluded: stats.utxo_increase,
      actual: stats.utxo_increase_actual,
    },
    blockClassifications: classificationSummary,
    historicalSupply: {
      available: false,
      reason: "coinstatsindex-required",
      utxoSupplySats: null,
    },
  };

  if (options.includeOutputDetails) {
    result.classifiedOutputs = classifications;
    result.spentOutpoints = spentOutpoints;
    result.bip30Originals = [];
    if (BIP30_CREATIONS.get(requestedHeight) === hash) {
      const event = [...BIP30_OVERWRITES.values()].find((entry) => entry.creationHeight === requestedHeight);
      const output = coinbase.vout.find((entry) => entry.n === event.vout);
      requireEqual(coinbase.txid, event.txid, "BIP30 original transaction");
      requireEqual(btcToSats(output.value).toString(), event.valueSats, "BIP30 original value");
      result.bip30Originals.push({
        ...outputRef(coinbase, output, 0), category: "bip30-original",
        reason: "historical-duplicate-coinbase-original",
      });
    }
  }
  if (options.includeOutputDetails && bip30Overwrite) {
    result.bip30Overwrites = [{
      ...bip30Overwrite,
      overwrittenHeight: requestedHeight,
      category: "bip30-overwritten",
      reason: "duplicate-coinbase-txid",
    }];
  }
  result.historicalSupply = await readHistoricalSupply(result, block, runner, options);
  if (await runner(["getblockhash", String(requestedHeight)], options) !== hash) {
    const error = new Error("canonical hash after read (possible reorganization)");
    error.reorganization = true;
    throw error;
  }
  return result;
}
