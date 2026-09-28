import test from "node:test";
import assert from "node:assert/strict";

import {
  btcToSats,
  classifyOutput,
  parseBitcoinCliOutput,
  parseBitcoinJson,
  parseBlockHeight,
  readBlock,
} from "../src/bitcoin-node.js";

test("parseBlockHeight accepts non-negative integer heights", () => {
  assert.equal(parseBlockHeight("840000"), 840000);
  assert.throws(() => parseBlockHeight("1.5"), /non-negative integer/);
  assert.throws(() => parseBlockHeight("-1"), /non-negative integer/);
});

test("parseBitcoinJson preserves decimal and unsafe integer tokens", () => {
  const result = parseBitcoinJson('{"btc":40.75061499,"huge":9007199254740993,"safe":42}');
  assert.equal(result.btc, "40.75061499");
  assert.equal(result.huge, "9007199254740993");
  assert.equal(result.safe, 42);
});

test("parseBitcoinCliOutput accepts bitcoin-cli's bare block hash format", () => {
  const hash = "0000000000000000000320283a032748cef8227873ff4872689bf23f1cda83a5";
  assert.equal(parseBitcoinCliOutput(`${hash}\n`), hash);
  assert.throws(() => parseBitcoinCliOutput("not-json"));
});

test("btcToSats converts BTC decimals without floating-point arithmetic", () => {
  assert.equal(btcToSats("40.75061499"), 4075061499n);
  assert.equal(btcToSats("0.00000001"), 1n);
  assert.equal(btcToSats("21000000"), 2100000000000000n);
  assert.throws(() => btcToSats("0.000000001"), /Invalid BTC amount/);
});

test("classifyOutput recognizes only conservative version-one cases", () => {
  const transaction = { txid: "abc" };
  const output = (hex) => ({ n: 0, value: "0.00000001", scriptPubKey: { hex } });

  assert.equal(classifyOutput(transaction, output("6a01ff")).reason, "op-return");
  assert.equal(classifyOutput(transaction, output("00")).reason, "script-evaluates-to-false");
  assert.equal(classifyOutput(transaction, output("51")), null);
});

test("readBlock validates and maps exact block accounting", async () => {
  const hash = "0000000000000000000320283a032748cef8227873ff4872689bf23f1cda83a5";
  const stats = {
    height: 840000,
    blockhash: hash,
    txs: 2,
    ins: 1,
    outs: 4,
    total_out: 100000003,
    totalfee: 1000,
    subsidy: 312500000,
    utxo_increase: 3,
    utxo_increase_actual: 2,
  };
  const block = {
    height: 840000,
    hash,
    previousblockhash: "previous",
    time: 1713571767,
    mediantime: 1713570208,
    tx: [
      {
        txid: "coinbase",
        vin: [{ coinbase: "03" }],
        vout: [{ n: 0, value: "3.12501000", scriptPubKey: { hex: "51" } }],
      },
      {
        txid: "transaction",
        vin: [{ txid: "prev", vout: 0, prevout: { value: "1.00001003", height: 839999 } }],
        vout: [
          { n: 0, value: "1.00000000", scriptPubKey: { hex: "51" } },
          { n: 1, value: "0.00000001", scriptPubKey: { hex: "6a" } },
          { n: 2, value: "0.00000002", scriptPubKey: { hex: "00" } },
        ],
      },
    ],
  };
  const runner = async ([method]) => {
    if (method === "getblockchaininfo") return { chain: "main", blocks: 1000000, headers: 1000000, initialblockdownload: false };
    if (method === "getindexinfo") return {};
    if (method === "getnetworkinfo") return { version: 280000 };
    if (method === "getblockhash") return hash;
    if (method === "getblockstats") return stats;
    if (method === "getblock") return block;
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await readBlock(840000, { runner, includeOutputDetails: true });

  assert.equal(result.actualCoinbaseOutputSats, "312501000");
  assert.equal(result.allowedBlockRewardSats, "312501000");
  assert.equal(result.unclaimedRewardSats, "0");
  assert.equal(result.spentPrevoutCount, 1);
  assert.equal(result.inputValueExCoinbaseSats, "100001003");
  assert.equal(result.outputValueIncCoinbaseSats, "412501003");
  assert.deepEqual(result.blockClassifications.coreExcluded, { count: 1, valueSats: "1" });
  assert.deepEqual(result.blockClassifications.provenImpossibleUtxo, { count: 1, valueSats: "2" });
  assert.equal(result.classifiedOutputs.length, 2);
  assert.deepEqual(result.spentOutpoints, [{ txid: "prev", vout: 0, creationHeight: 839999 }]);
  assert.equal(result.historicalSupply.available, false);
});

test("readBlock isolates the unspendable genesis subsidy", async () => {
  const hash = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
  const runner = async ([method]) => {
    if (method === "getblockchaininfo") return { chain: "main", blocks: 1000000, headers: 1000000, initialblockdownload: false };
    if (method === "getindexinfo") return {};
    if (method === "getnetworkinfo") return { version: 280000 };
    if (method === "getblockhash") return hash;
    if (method === "getblockstats") return {
      height: 0,
      blockhash: hash,
      txs: 1,
      ins: 0,
      outs: 1,
      total_out: 0,
      totalfee: 0,
      subsidy: 5000000000,
      utxo_increase: 1,
      utxo_increase_actual: 0,
    };
    if (method === "getblock") return {
      height: 0,
      hash,
      time: 1231006505,
      mediantime: 1231006505,
      tx: [{
        txid: "genesis",
        vin: [{ coinbase: "04ffff001d" }],
        vout: [{ n: 0, value: "50.00000000", scriptPubKey: { hex: "41aaac" } }],
      }],
    };
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await readBlock(0, { runner });
  assert.equal(result.previousHash, null);
  assert.equal(result.actualCoinbaseOutputSats, "5000000000");
  assert.deepEqual(result.blockClassifications.genesis, {
    count: 1,
    valueSats: "5000000000",
  });
});

test("readBlock measures a completely unclaimed block reward", async () => {
  const hash = "0000000000000000004b27f9ee7ba33d6f048f684aaeb0eea4befd80f1701126";
  const runner = async ([method]) => {
    if (method === "getblockchaininfo") return { chain: "main", blocks: 1000000, headers: 1000000, initialblockdownload: false };
    if (method === "getindexinfo") return {};
    if (method === "getnetworkinfo") return { version: 280000 };
    if (method === "getblockhash") return hash;
    if (method === "getblockstats") return {
      height: 501726,
      blockhash: hash,
      txs: 1,
      ins: 0,
      outs: 1,
      total_out: 0,
      totalfee: 0,
      subsidy: 1250000000,
      utxo_increase: 1,
      utxo_increase_actual: 1,
    };
    if (method === "getblock") return {
      height: 501726,
      hash,
      previousblockhash: "previous",
      time: 1514638520,
      mediantime: 1514634783,
      tx: [{
        txid: "zero-coinbase",
        vin: [{ coinbase: "03de" }],
        vout: [{ n: 0, value: "0.00000000", scriptPubKey: { hex: "51" } }],
      }],
    };
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await readBlock(501726, { runner });
  assert.equal(result.actualCoinbaseOutputSats, "0");
  assert.equal(result.unclaimedRewardSats, "1250000000");
});

test("readBlock recognizes the canonical BIP30 overwrite at height 91842", async () => {
  const hash = "00000000000a4d0a398161ffc163c503763b1f4360639393e0e4c8e300e0caec";
  const duplicateTxid = "d5d27987d2a3dfc724e359870c6644b40e497bdc0589a033220fe15429d88599";
  const runner = async ([method]) => {
    if (method === "getblockchaininfo") return { chain: "main", blocks: 1000000, headers: 1000000, initialblockdownload: false };
    if (method === "getindexinfo") return {};
    if (method === "getnetworkinfo") return { version: 280000 };
    if (method === "getblockhash") return hash;
    if (method === "getblockstats") return {
      height: 91842,
      blockhash: hash,
      txs: 1,
      ins: 0,
      outs: 1,
      total_out: 0,
      totalfee: 0,
      subsidy: 5000000000,
      utxo_increase: 1,
      utxo_increase_actual: 0,
    };
    if (method === "getblock") return {
      height: 91842,
      hash,
      previousblockhash: "previous",
      time: 1284767192,
      mediantime: 1284761000,
      tx: [{
        txid: duplicateTxid,
        vin: [{ coinbase: "duplicate" }],
        vout: [{ n: 0, value: "50.00000000", scriptPubKey: { hex: "41aaac" } }],
      }],
    };
    throw new Error(`Unexpected method: ${method}`);
  };

  const result = await readBlock(91842, { runner, includeOutputDetails: true });
  assert.deepEqual(result.blockClassifications.bip30Overwritten, {
    count: 1,
    valueSats: "5000000000",
  });
  assert.equal(result.bip30Overwrites[0].creationHeight, 91812);
  assert.equal(result.bip30Overwrites[0].txid, duplicateTxid);
});
