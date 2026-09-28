import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SCHEMA_VERSION, CLASSIFIER_VERSION, SUPPLY_CALCULATION_VERSION } from "./bitcoin-node.js";

import { compactDatabase } from "./compact-storage.js";
const DATABASE_VERSION = 2;
import { CATEGORY_KEYS, same, validateStoredBlock, buildSnapshot } from "./snapshot-accounting.js";

export class SupplyStore {
  constructor(path, startHeight) {
    if (!Number.isSafeInteger(startHeight) || startHeight < 0) throw new Error("Invalid start height");
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      const version = this.db.prepare("PRAGMA user_version").get().user_version;
      if (version !== 0 && version !== 1 && version !== DATABASE_VERSION) throw new Error("Unsupported database version");
      if (version === 0 && this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get()) {
        throw new Error("Refusing to initialize a nonempty unversioned database");
      }
      this.db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      if (version === 0) this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE blocks (
          height INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, previous_hash TEXT,
          time INTEGER NOT NULL, median_time INTEGER NOT NULL,
          transaction_count INTEGER NOT NULL, input_count INTEGER NOT NULL, output_count INTEGER NOT NULL,
          fees_sats INTEGER NOT NULL, subsidy_sats INTEGER NOT NULL, coinbase_sats INTEGER NOT NULL,
          unclaimed_sats INTEGER NOT NULL, utxo_count_delta INTEGER NOT NULL,
          core_version INTEGER NOT NULL, schema_version INTEGER NOT NULL,
          processed_at TEXT NOT NULL, record_json TEXT NOT NULL
        ) STRICT;
        CREATE TABLE supply_snapshots (
          height INTEGER PRIMARY KEY REFERENCES blocks(height) ON DELETE CASCADE,
          utxo_count INTEGER NOT NULL, utxo_sats INTEGER NOT NULL, excluded_sats INTEGER NOT NULL,
          complete_history INTEGER NOT NULL CHECK(complete_history IN (0,1)),
          genesis_sats INTEGER, bip30_sats INTEGER, scripts_sats INTEGER, unclaimed_sats INTEGER,
          proven_impossible_sats INTEGER, created_sats INTEGER, snapshot_json TEXT NOT NULL
        ) STRICT;
        CREATE TABLE classified_outputs (
          txid TEXT NOT NULL, vout INTEGER NOT NULL, creation_hash TEXT NOT NULL,
          creation_height INTEGER NOT NULL REFERENCES blocks(height) ON DELETE CASCADE,
          value_sats INTEGER NOT NULL CHECK(value_sats >= 0), script_hex TEXT NOT NULL,
          category TEXT NOT NULL, reason TEXT NOT NULL,
          classifier_version INTEGER NOT NULL, core_version INTEGER NOT NULL,
          spent_height INTEGER REFERENCES blocks(height), spent_hash TEXT,
          overwritten_height INTEGER REFERENCES blocks(height), overwritten_hash TEXT,
          PRIMARY KEY(txid, vout, creation_hash),
          CHECK(spent_height IS NULL OR overwritten_height IS NULL)
        ) STRICT;
        CREATE INDEX classified_outpoints ON classified_outputs(txid, vout, creation_height);
        CREATE INDEX classified_active ON classified_outputs(category, spent_height, overwritten_height);
        CREATE TABLE sync_state (
          id INTEGER PRIMARY KEY CHECK(id=1), start_height INTEGER NOT NULL,
          last_height INTEGER, last_hash TEXT, schema_version INTEGER NOT NULL,
          classifier_version INTEGER NOT NULL, calculation_version INTEGER NOT NULL,
          last_readiness_check TEXT, last_commit_at TEXT
        ) STRICT;
        PRAGMA user_version=1;
        COMMIT;
      `);
      if (version === 0) compactDatabase(this.db);
      this.compact = this.db.prepare("PRAGMA user_version").get().user_version === 2;
      this.db.exec(`CREATE TABLE IF NOT EXISTS reorg_events (id INTEGER PRIMARY KEY, old_height INTEGER NOT NULL, old_hash TEXT NOT NULL, ancestor_height INTEGER, ancestor_hash TEXT, removed_blocks INTEGER NOT NULL, recorded_at TEXT NOT NULL) STRICT`);
      this.db.prepare(`INSERT OR IGNORE INTO sync_state
        (id,start_height,schema_version,classifier_version,calculation_version) VALUES(1,?,?,?,?)`)
        .run(startHeight, SCHEMA_VERSION, CLASSIFIER_VERSION, SUPPLY_CALCULATION_VERSION);
      const state = this.state();
      same(state.start_height, startHeight, "Database range start (use a separate file for another range)");
      same(state.schema_version, SCHEMA_VERSION, "Reader schema version");
      same(state.classifier_version, CLASSIFIER_VERSION, "Classifier version");
      same(state.calculation_version, SUPPLY_CALCULATION_VERSION, "Supply calculation version");
      this.insertBlock = this.db.prepare("INSERT INTO blocks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      this.insertSnapshot = this.db.prepare("INSERT INTO supply_snapshots VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
      this.insertOutput = this.db.prepare(`INSERT INTO classified_outputs
        (txid,vout,creation_hash,creation_height,value_sats,script_hex,category,reason,classifier_version,core_version)
        VALUES(?,?,?,?,?,?,?,?,?,?)`);
      const table = this.compact ? "output_data" : "classified_outputs";
      const txid = this.compact ? "unhex(?)" : "?";
      const category = this.compact ? "rule_id IN (SELECT id FROM output_rules WHERE category" : "category";
      const end = this.compact ? ")" : "";
      this.spendOutput = this.db.prepare(`UPDATE ${table} SET spent_height=?${this.compact ? "" : ", spent_hash=?"}
        WHERE txid=${txid} AND vout=? AND creation_height=? AND spent_height IS NULL AND overwritten_height IS NULL
        AND ${category} IN ('proven-impossible-utxo','bip30-original')${end}`);
      this.overwriteOutput = this.db.prepare(`UPDATE ${table} SET overwritten_height=?${this.compact ? "" : ", overwritten_hash=?"}
        WHERE txid=${txid} AND vout=? AND creation_height=? AND ${category}='bip30-original'${end}
        AND spent_height IS NULL AND overwritten_height IS NULL`);
      this.activeImpossible = this.db.prepare(`SELECT COALESCE(SUM(value_sats),0) AS value FROM ${table}
        WHERE ${category}='proven-impossible-utxo'${end} AND spent_height IS NULL AND overwritten_height IS NULL`);
      this.activeImpossible.setReadBigInts(true);
      if (this.compact) this.db.exec("CREATE INDEX IF NOT EXISTS active_output_rules ON output_data(rule_id,value_sats) WHERE spent_height IS NULL AND overwritten_height IS NULL");
    } catch (error) { this.db.close(); throw error; }
  }

  state() { return this.db.prepare("SELECT * FROM sync_state WHERE id=1").get(); }
  snapshot(height) {
    const row = this.db.prepare("SELECT snapshot_json FROM supply_snapshots WHERE height=?").get(height);
    return row ? JSON.parse(row.snapshot_json) : null;
  }
  blockHash(height) { return this.db.prepare("SELECT hash FROM blocks WHERE height=?").get(height)?.hash ?? null; }

  /** All writes, lifetime changes and the checkpoint commit together. */
  commitBatch(blocks, readinessCheckedAt) {
    if (!blocks.length) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let state = this.state();
      let previous = state.last_height === null ? null : this.snapshot(state.last_height);
      for (const block of blocks) {
        const s = block.historicalSupply;
        validateStoredBlock(block, state);
        const timestamp = new Date().toISOString();
        // Keep all scalar reader/source fields, without retaining ordinary input lists.
        const { classifiedOutputs, spentOutpoints, bip30Originals, ...record } = block;
        this.insertBlock.run(block.height, block.hash, block.previousHash,
          block.time, block.medianTime, block.transactionCount, block.inputCountExCoinbase,
          block.outputCountIncCoinbase, BigInt(block.feesSats), BigInt(block.allowedSubsidySats),
          BigInt(block.actualCoinbaseOutputSats), BigInt(block.unclaimedRewardSats), block.utxoCountDelta.actual,
          s.source.coreVersion, block.schemaVersion, timestamp, JSON.stringify(record));
        for (const output of [...classifiedOutputs, ...bip30Originals]) {
          this.insertOutput.run(output.txid, output.vout, block.hash, block.height,
            BigInt(output.valueSats), output.scriptHex, output.category, output.reason,
            block.classifierVersion, s.source.coreVersion);
        }
        for (const input of spentOutpoints) {
          if (!Number.isSafeInteger(input.creationHeight)) throw new Error("Missing spent prevout creation height");
          this.spendOutput.run(block.height, ...(this.compact ? [] : [block.hash]), input.txid, input.vout, input.creationHeight);
        }
        for (const overwrite of block.bip30Overwrites ?? []) {
          const { changes } = this.overwriteOutput.run(block.height, ...(this.compact ? [] : [block.hash]),
            overwrite.txid, overwrite.vout, overwrite.creationHeight);
          if (overwrite.creationHeight >= state.start_height) same(changes, 1, "Tracked BIP30 original");
        }
        const trackedImpossible = this.activeImpossible.get().value;
        const snapshot = buildSnapshot(block, previous, state, trackedImpossible);
        const { rangeExclusions, completeHistory: complete } = snapshot;
        const utxo = BigInt(s.utxoSupplySats);
        const created = snapshot.createdSupplySats === null ? null : BigInt(snapshot.createdSupplySats);
        this.insertSnapshot.run(block.height, s.utxoCount, utxo, BigInt(s.cumulativeExcludedSats), Number(complete),
          ...CATEGORY_KEYS.map((key) => complete ? BigInt(rangeExclusions[key]) : null),
          complete ? trackedImpossible : null, created, JSON.stringify(snapshot));
        this.db.prepare(`UPDATE sync_state SET last_height=?,last_hash=?,last_readiness_check=?,last_commit_at=? WHERE id=1`)
          .run(block.height, block.hash, readinessCheckedAt, timestamp);
        state = this.state();
        previous = snapshot;
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  rollbackTo(height, expectedTipHash) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.state();
      same(state.last_hash, expectedTipHash, "Rollback checkpoint changed");
      if (state.last_height === null || !Number.isSafeInteger(height)
        || height < state.start_height - 1 || height >= state.last_height) throw new Error("Invalid rollback height");
      const hash = height < state.start_height ? null : this.blockHash(height);
      if (height >= state.start_height && hash === null) throw new Error("Missing rollback ancestor");
      const table = this.compact ? "output_data" : "classified_outputs";
      for (const kind of ["spent", "overwritten"]) {
        this.db.prepare(`UPDATE ${table} SET ${kind}_height=NULL${this.compact ? "" : `, ${kind}_hash=NULL`} WHERE ${kind}_height>?`).run(height);
      }
      this.db.prepare("DELETE FROM blocks WHERE height>?").run(height);
      this.db.prepare("UPDATE sync_state SET last_height=?,last_hash=?,last_commit_at=? WHERE id=1")
        .run(hash === null ? null : height, hash, new Date().toISOString());
      const removed = state.last_height - height;
      this.db.prepare("INSERT INTO reorg_events(old_height,old_hash,ancestor_height,ancestor_hash,removed_blocks,recorded_at) VALUES(?,?,?,?,?,?)")
        .run(state.last_height,state.last_hash,hash === null ? null : height,hash,removed,new Date().toISOString());
      this.db.exec("COMMIT");
      return { removed, ancestorHeight: hash === null ? null : height, ancestorHash: hash };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  close() { this.db.close(); }
}
