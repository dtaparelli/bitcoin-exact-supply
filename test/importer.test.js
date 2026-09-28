import { chainFixture } from "../fixtures/chain.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { scanRange } from "../src/importer.js";
import { SupplyStore } from "../src/supply-store.js";

const hash = (h) => (h + 1).toString(16).padStart(64, "0");
const genesis = 5000000000n;
const ceiling = 2099999997690000n;
function database(t) {
  const dir = mkdtempSync(join(tmpdir(), "supply-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "pilot.sqlite");
}
function inspect(path, callback) {
  const db = new DatabaseSync(path);
  try { return callback(db); } finally { db.close(); }
}

test("durable scan/resume is idempotent and stores exact full bar and metadata", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(8, { 1: { script: 3n }, 2: { unclaimed: 2n } });
  const first = await scanRange(0, 7, 2, { ...f, dbPath, maxBatches: 1 });
  assert.equal(first.status, "batch-limit");
  assert.equal(first.checkpoint.last_height, 1);
  const resumed = await scanRange(0, 7, 3, { ...f, dbPath });
  assert.equal(resumed.imported, 6);
  const again = await scanRange(0, 7, 2, { ...f, dbPath });
  assert.equal(again.imported, 0);
  inspect(dbPath, (db) => {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM blocks").get().n, 8);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const row = db.prepare("SELECT * FROM supply_snapshots WHERE height=7").get();
    const s = JSON.parse(row.snapshot_json);
    assert.equal(s.completeHistory, true);
    assert.equal(s.cumulativeExclusionBreakdown.scriptsSats, "3");
    assert.equal(s.cumulativeExclusionBreakdown.unclaimedRewardsSats, "2");
    assert.equal(s.createdSupplySats, "39999999998");
    assert.equal(Object.values(s.bar).reduce((a, b) => a + BigInt(b), 0n), 2100000000000000n);
    assert.equal(db.prepare("SELECT typeof(utxo_sats) AS t FROM supply_snapshots LIMIT 1").get().t, "integer");
    const record = JSON.parse(db.prepare("SELECT record_json FROM blocks WHERE height=2").get().record_json);
    assert.equal(record.inputValueExCoinbaseSats, "90071992547409931234");
    assert.equal(record.spentOutpoints, undefined);
  });
});

test("a middle-of-chain pilot never labels partial categories as cumulative", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(8, { 1: { script: 100n }, 5: { script: 3n, impossible: 7n } });
  await scanRange(5, 7, 2, { ...f, dbPath });
  const store = new SupplyStore(dbPath, 5);
  try {
    const s = store.snapshot(7);
    assert.equal(s.completeHistory, false);
    assert.equal(s.rangeExclusions.scriptsSats, "3");
    assert.equal(s.rangeTrackedImpossibleUtxoSats, "7");
    assert.equal(s.cumulativeExclusionBreakdown, null);
    assert.equal(s.cumulativeProvenImpossibleUtxoSats, null);
    assert.equal(s.createdSupplySats, null);
    assert.equal(s.bar, null);
    assert.equal(s.cumulativeExcludedSats, "5000000103");
  } finally { store.close(); }
  assert.throws(() => new SupplyStore(dbPath, 0), /range start/);
});

test("RPC failure discards the entire pending batch; retry starts from checkpoint", async (t) => {
  const dbPath = database(t);
  const f = chainFixture();
  await assert.rejects(scanRange(0, 7, 2, { ...f, dbPath, reader: async (h, o) => {
    if (h === 3) throw new Error("connection lost");
    return f.reader(h, o);
  } }), /connection lost/);
  inspect(dbPath, (db) => {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM blocks").get().n, 2);
    assert.equal(db.prepare("SELECT last_height FROM sync_state").get().last_height, 1);
  });
  const result = await scanRange(0, 7, 2, { ...f, dbPath });
  assert.equal(result.imported, 6);
});

test("SQL constraint failure rolls back blocks, snapshots, outputs and checkpoint together", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(4, { 2: { impossible: 7n }, 3: { impossible: 8n } });
  const store = new SupplyStore(dbPath, 0);
  try {
    store.commitBatch(f.blocks.slice(0, 2), "ready");
    f.blocks[3].classifiedOutputs.push(structuredClone(f.blocks[3].classifiedOutputs[0]));
    assert.throws(() => store.commitBatch(f.blocks.slice(2), "ready"), /UNIQUE/);
    assert.equal(store.state().last_height, 1);
    assert.equal(store.snapshot(2), null);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM classified_outputs WHERE creation_height>=2").get().n, 0);
  } finally { store.close(); }
});

test("checkpoint mismatch and batch-end reorg leave committed rows untouched", async (t) => {
  const dbPath = database(t);
  const f = chainFixture();
  await scanRange(0, 1, 2, { ...f, dbPath });
  const forked = async (args) => args[0] === "getblockhash" ? "fork" : f.runner(args);
  await assert.rejects(scanRange(0, 7, 2, { ...f, dbPath, runner: forked, reorgPolicy: "stop" }), /Reorganization at stored height/);
  const during = async (args) => args[0] === "getblockhash" && args[1] === "3" ? "fork" : f.runner(args);
  await assert.rejects(scanRange(0, 7, 2, { ...f, dbPath, runner: during, reorgPolicy: "stop" }), /batch discarded/);
  inspect(dbPath, (db) => assert.equal(db.prepare("SELECT COUNT(*) AS n FROM blocks").get().n, 2));
});

test("readiness failure and parent mismatch never commit a batch", async (t) => {
  const dbPath = database(t);
  const f = chainFixture();
  const behind = async (args) => args[0] === "getindexinfo"
    ? { coinstatsindex: { synced: false } } : f.runner(args);
  await assert.rejects(scanRange(0, 7, 2, { ...f, dbPath, runner: behind, readinessWait: async () => {} }), /not ready/);
  f.blocks[1].previousHash = "bad-parent";
  await assert.rejects(scanRange(0, 7, 2, { ...f, dbPath }), /Parent mismatch/);
  inspect(dbPath, (db) => assert.equal(db.prepare("SELECT COUNT(*) AS n FROM blocks").get().n, 0));
});

test("graceful interruption discards an incomplete batch and resumes cleanly", async (t) => {
  const dbPath = database(t);
  const f = chainFixture();
  const controller = new AbortController();
  const result = await scanRange(0, 7, 2, { ...f, dbPath, signal: controller.signal,
    reader: async (h, o) => { if (h === 3) controller.abort(); return f.reader(h, o); } });
  assert.equal(result.status, "interrupted");
  assert.equal(result.checkpoint.last_height, 1);
  const resumed = await scanRange(0, 7, 2, { ...f, dbPath });
  assert.equal(resumed.imported, 6);
});

test("temporary per-block index lag retries without committing unavailable supply", async (t) => {
  const f = chainFixture(2);
  const dbPath = database(t);
  let lagged = false;
  const reader = async (h, o) => {
    const block = await f.reader(h, o);
    if (h === 1 && !lagged) {
      lagged = true;
      block.historicalSupply = { available: false, reason: "coinstatsindex-not-ready" };
    }
    return block;
  };
  const result = await scanRange(0, 1, 2, { ...f, dbPath, reader, readinessWait: async () => {} });
  assert.equal(result.readinessRetries, 1);
  assert.equal(result.imported, 2);
  assert.equal(result.checkpoint.last_height, 1);
});

test("transient transport errors retry with bounds; accounting errors do not retry", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(2);
  let attempts = 0;
  const runner = async (args) => {
    if (args[0] === "getblockchaininfo" && ++attempts === 1) {
      const error = new Error("transient SSH error"); error.retryable = true; throw error;
    }
    return f.runner(args);
  };
  const result = await scanRange(0, 1, 2, { ...f, dbPath, runner, retryDelayMs: 1 });
  assert.equal(result.retries, 1);
  assert.equal(result.rpcFailures, 1);
  const other = database(t);
  let reads = 0;
  await assert.rejects(scanRange(0, 1, 2, { ...f, dbPath: other, reader: async () => {
    reads++; throw new Error("invariant mismatch");
  } }), /invariant mismatch/);
  assert.equal(reads, 1);
});

test("exceptional output lifetimes and BIP30 overwrites remain distinct", async (t) => {
  const dbPath = database(t);
  // Synthetic storage lifecycle test; not a claim that OP_FALSE is spendable.
  const f = chainFixture(5, { 1: { impossible: 7n }, 2: { original: true },
    3: { spends: [{ txid: "0".repeat(63) + "1", vout: 0, creationHeight: 1 }] }, 4: { overwrite: 2 } });
  await scanRange(0, 4, 2, { ...f, dbPath });
  const store = new SupplyStore(dbPath, 0);
  try {
    assert.equal(store.snapshot(1).cumulativeProvenImpossibleUtxoSats, "7");
    assert.equal(store.snapshot(3).cumulativeProvenImpossibleUtxoSats, "0");
    const spent = store.db.prepare("SELECT * FROM classified_outputs WHERE creation_height=1").get();
    assert.equal(spent.spent_height, 3);
    assert.equal(spent.overwritten_height, null);
    const overwritten = store.db.prepare("SELECT * FROM classified_outputs WHERE creation_height=2").get();
    assert.equal(overwritten.overwritten_height, 4);
    assert.equal(overwritten.spent_height, null);
  } finally { store.close(); }
});

test("invalid cumulative accounting rolls back a complete-history batch", async (t) => {
  const f = chainFixture(2);
  f.blocks[0].historicalSupply.blockExclusions.genesisSats = "0";
  const dbPath = database(t);
  await assert.rejects(scanRange(0, 1, 2, { ...f, dbPath }), /Cumulative exclusion categories/);
  inspect(dbPath, (db) => assert.equal(db.prepare("SELECT COUNT(*) AS n FROM blocks").get().n, 0));
});

test("a killed writer loses uncommitted SQL changes and can resume", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(4);
  await scanRange(0, 1, 2, { ...f, dbPath });
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    db.exec('DELETE FROM supply_snapshots');
    db.exec('UPDATE sync_state SET last_height=999');
    process.stdout.write('uncommitted\\n');
    setInterval(() => {}, 1000);
  `, dbPath], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  await once(child.stdout, "data");
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  inspect(dbPath, (db) => {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM supply_snapshots").get().n, 2);
    assert.equal(db.prepare("SELECT last_height FROM sync_state").get().last_height, 1);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  });
  assert.equal((await scanRange(0, 3, 2, { ...f, dbPath })).imported, 2);
});

test("offline audit accepts a valid store and rejects mismatched monetary columns", async (t) => {
  const dbPath = database(t);
  await scanRange(0, 1, 2, { ...chainFixture(2), dbPath });
  const script = fileURLToPath(new URL("../scripts/audit-store.js", import.meta.url));
  const audit = () => execFileSync(process.execPath, [script, dbPath], { encoding: "utf8", stdio: "pipe" });
  assert.equal(JSON.parse(audit())[0].blocks, 2);
  inspect(dbPath, (db) => db.exec("UPDATE supply_snapshots SET utxo_sats=utxo_sats+1 WHERE height=1"));
  assert.throws(audit);
});


test("rollback restores lifetimes and snapshots, removes orphan outputs, then imports a replacement", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(6, { 1: { impossible: 7n }, 2: { original: true },
    3: { spends: [{ txid: "0".repeat(63) + "1", vout: 0, creationHeight: 1 }], impossible: 8n },
    4: { overwrite: 2 } });
  await scanRange(0, 5, 2, { ...f, dbPath });
  const store = new SupplyStore(dbPath, 0);
  try {
    assert.throws(() => store.rollbackTo(2, "stale"), /checkpoint changed/);
    assert.equal(store.state().last_height, 5);
    assert.equal(store.rollbackTo(2, hash(5)).removed, 3);
    assert.equal(store.snapshot(2).rangeTrackedImpossibleUtxoSats, "7");
    assert.equal(store.activeImpossible.get().value, 7n);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM classified_outputs WHERE creation_height>2 OR spent_height IS NOT NULL OR overwritten_height IS NOT NULL").get().n, 0);
    assert.equal(store.snapshot(3), null);
  } finally { store.close(); }
  const fork = chainFixture(6, { 1: { impossible: 7n }, 2: { original: true } });
  for (let h = 2; h < 6; h++) {
    fork.blocks[h].hash = hash(h + 100);
    fork.blocks[h].historicalSupply.source.hash = hash(h + 100);
    if (h > 2) fork.blocks[h].previousHash = hash(h + 99);
  }
  const runner = async (args) => args[0] === "getblockhash" ? fork.blocks[Number(args[1])].hash : fork.runner(args);
  const result = await scanRange(0, 5, 2, { ...fork, runner, dbPath });
  assert.equal(result.reorgs, 1);
  assert.equal(result.checkpoint.last_hash, hash(105));
  inspect(dbPath, db => {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reorg_events").get().n, 2);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });
});

test("partial range resets when the fork predates its start, bounded recovery refuses deeper forks", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(8);
  await scanRange(3, 6, 2, { ...f, dbPath });
  for (let h = 3; h < 8; h++) {
    f.blocks[h].hash = hash(h + 100);
    f.blocks[h].historicalSupply.source.hash = hash(h + 100);
    f.blocks[h].previousHash = hash(h + 99);
  }
  const runner = async (args) => args[0] === "getblockhash" ? f.blocks[Number(args[1])].hash : f.runner(args);
  await assert.rejects(scanRange(3, 7, 2, { ...f, runner, dbPath, maxReorgDepth: 2 }), /No common ancestor/);
  const result = await scanRange(3, 7, 2, { ...f, runner, dbPath });
  assert.equal(result.reorgs, 1);
  assert.equal(result.imported, 5);
  inspect(dbPath, db => assert.equal(db.prepare("SELECT ancestor_height FROM reorg_events").get().ancestor_height, null));
});

test("unstable pending batches are discarded with bounded retries", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(4);
  const runner = async args => args[0] === "getblockhash" && args[1] === "1" ? "fork" : f.runner(args);
  const events = [];
  await assert.rejects(scanRange(0, 3, 2, { ...f, runner, dbPath, onProgress: e => events.push(e) }), /batch discarded/);
  assert.equal(events.filter(e => e.event === 'batch-discarded').length, 3);
  inspect(dbPath, db => assert.equal(db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n, 0));
});

test("legacy copy conversion preserves records and original database", async (t) => {
  const dbPath = database(t);
  await scanRange(0, 1, 2, { ...chainFixture(2), dbPath });
  // Reconstruct v1 output representation to exercise the actual migration.
  inspect(dbPath, db => db.exec(`CREATE TABLE old_outputs AS SELECT * FROM classified_outputs;
    DROP TRIGGER classified_insert; DROP VIEW classified_outputs; DROP TABLE output_data;
    DROP TABLE output_rules; ALTER TABLE old_outputs RENAME TO classified_outputs; PRAGMA user_version=1;`));
  const destination = dbPath + '.compact';
  execFileSync(process.execPath, ['scripts/compact-store.js', dbPath, destination]);
  inspect(dbPath, db => assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1));
  const store = new SupplyStore(destination, 0);
  try {
    assert.equal(store.snapshot(1).utxoSupplySats, '5000000000');
    assert.equal(store.db.prepare('SELECT value_sats FROM classified_outputs').get().value_sats, 5000000000);
  } finally { store.close(); }
  assert.throws(() => execFileSync(process.execPath, ['scripts/compact-store.js', dbPath, destination], { stdio: 'pipe' }), /Command failed/);
});

test("rollback failure restores every lifecycle change and checkpoint atomically", async (t) => {
  const dbPath = database(t);
  const f = chainFixture(4, { 1: { impossible: 7n }, 3: { spends: [{ txid: '0'.repeat(63)+'1', vout: 0, creationHeight: 1 }] } });
  await scanRange(0, 3, 2, { ...f, dbPath });
  const store = new SupplyStore(dbPath, 0);
  try {
    store.db.exec("CREATE TRIGGER refuse_rollback BEFORE DELETE ON blocks BEGIN SELECT RAISE(ABORT,'injected rollback failure'); END");
    assert.throws(() => store.rollbackTo(1, hash(3)), /injected rollback failure/);
    assert.equal(store.state().last_height, 3);
    assert.equal(store.db.prepare('SELECT spent_height FROM classified_outputs WHERE creation_height=1').get().spent_height, 3);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM reorg_events').get().n, 0);
    assert.ok(store.snapshot(3));
  } finally { store.close(); }
});
