import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SCHEMA_VERSION, CLASSIFIER_VERSION, SUPPLY_CALCULATION_VERSION, scheduledSupplySats } from './bitcoin-node.js';
import { CATEGORY_KEYS, same, validateStoredBlock, buildSnapshot } from './snapshot-accounting.js';

export const HISTORY_VERSION = 100;
const ceiling = scheduledSupplySats(6930000);
const hex = value => {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid 32-byte identity');
  return Buffer.from(value, 'hex');
};
const categories = ['genesis_sats','bip30_sats','scripts_sats','unclaimed_sats'];

/** Historical totals, selected evidence and only active accounting state. */
export class HistoryStore {
  constructor(path, startHeight, options = {}) {
    if (!Number.isSafeInteger(startHeight) || startHeight < 0) throw new Error('Invalid start height');
    this.readOnly = options.readOnly === true;
    if (!this.readOnly && path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { readOnly: this.readOnly, timeout: 5000 });
    try {
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version !== 0 && version !== HISTORY_VERSION) throw new Error('Not a lean history database; use a separate file');
      if (version === 0) {
        if (this.readOnly || this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get()) throw new Error('Refusing uninitialized/nonempty database');
        this.db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE history (
            height INTEGER PRIMARY KEY, hash BLOB NOT NULL CHECK(length(hash)=32),
            time INTEGER NOT NULL, median_time INTEGER NOT NULL, core_version INTEGER NOT NULL,
            utxo_count INTEGER NOT NULL CHECK(utxo_count>=0), utxo_sats INTEGER NOT NULL CHECK(utxo_sats>=0),
            excluded_sats INTEGER NOT NULL CHECK(excluded_sats>=0),
            genesis_sats INTEGER NOT NULL CHECK(genesis_sats>=0), bip30_sats INTEGER NOT NULL CHECK(bip30_sats>=0),
            scripts_sats INTEGER NOT NULL CHECK(scripts_sats>=0), unclaimed_sats INTEGER NOT NULL CHECK(unclaimed_sats>=0),
            impossible_sats INTEGER NOT NULL CHECK(impossible_sats>=0)
          ) STRICT;
          CREATE TABLE sync_state (
            id INTEGER PRIMARY KEY CHECK(id=1), start_height INTEGER NOT NULL, last_height INTEGER, last_hash TEXT,
            schema_version INTEGER NOT NULL, classifier_version INTEGER NOT NULL, calculation_version INTEGER NOT NULL,
            last_readiness_check TEXT, last_commit_at TEXT
          ) STRICT;
          CREATE TABLE active_outputs (
            creation_height INTEGER NOT NULL REFERENCES history(height), txid BLOB NOT NULL CHECK(length(txid)=32),
            vout INTEGER NOT NULL, value_sats INTEGER NOT NULL CHECK(value_sats>0),
            category TEXT NOT NULL CHECK(category IN ('proven-impossible-utxo','bip30-original')),
            PRIMARY KEY(creation_height,txid,vout)
          ) STRICT, WITHOUT ROWID;
          CREATE TABLE educational_events (
            height INTEGER PRIMARY KEY REFERENCES history(height), detail_json TEXT NOT NULL
          ) STRICT;
          PRAGMA user_version=100;`);
        this.db.prepare('INSERT INTO sync_state(id,start_height,schema_version,classifier_version,calculation_version) VALUES(1,?,?,?,?)')
          .run(startHeight,SCHEMA_VERSION,CLASSIFIER_VERSION,SUPPLY_CALCULATION_VERSION);
        this.db.exec("COMMIT");
      }
      this.db.exec('PRAGMA foreign_keys=ON');
      if (!this.readOnly) this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      const state = this.state();
      same(state.start_height,startHeight,'Database range start');
      same(state.schema_version,SCHEMA_VERSION,'Reader schema version');
      same(state.classifier_version,CLASSIFIER_VERSION,'Classifier version');
      same(state.calculation_version,SUPPLY_CALCULATION_VERSION,'Supply calculation version');
      this.getRow = this.db.prepare('SELECT * FROM history WHERE height=?');
      this.getRow.setReadBigInts(true);
      if (!this.readOnly) {
        this.insert = this.db.prepare('INSERT INTO history VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
        this.track = this.db.prepare('INSERT INTO active_outputs VALUES(?,?,?,?,?)');
        this.spend = this.db.prepare('DELETE FROM active_outputs WHERE creation_height=? AND txid=? AND vout=?');
        this.overwrite = this.db.prepare("DELETE FROM active_outputs WHERE creation_height=? AND txid=? AND vout=? AND category='bip30-original'");
        this.impossible = this.db.prepare("SELECT COALESCE(SUM(value_sats),0) AS value FROM active_outputs WHERE category='proven-impossible-utxo'");
        this.impossible.setReadBigInts(true);
      }
    } catch (error) { this.db.close(); throw error; }
  }
  state() { return this.db.prepare('SELECT * FROM sync_state WHERE id=1').get(); }
  blockHash(height) { const row = this.getRow.get(height); return row ? Buffer.from(row.hash).toString('hex') : null; }
  snapshot(height) {
    const r = this.getRow.get(height);
    if (!r) return null;
    const state = this.state();
    const prior = height > state.start_height ? this.getRow.get(height-1) : null;
    if (height > state.start_height && !prior) throw new Error('Missing historical predecessor');
    const range = row => Object.fromEntries(CATEGORY_KEYS.map((key,i) => [key,(row?.[categories[i]] ?? 0n).toString()]));
    const previous = prior ? { rangeExclusions:range(prior),utxoSupplySats:prior.utxo_sats.toString(),
      cumulativeExcludedSats:prior.excluded_sats.toString(),utxoCount:Number(prior.utxo_count) } : null;
    const hash = Buffer.from(r.hash).toString('hex');
    const scheduled = scheduledSupplySats(height);
    const s = {
      available:true,calculationVersion:state.calculation_version,
      source:{height,hash,chain:'main',coreVersion:Number(r.core_version)},
      utxoSupplySats:r.utxo_sats.toString(),utxoCount:Number(r.utxo_count),cumulativeExcludedSats:r.excluded_sats.toString(),
      scheduledSubsidySats:scheduled.toString(),remainingScheduledSubsidySats:(ceiling-scheduled).toString(),
      subsidyRoundingGapSats:(2100000000000000n-ceiling).toString(),
      blockExclusions:Object.fromEntries(CATEGORY_KEYS.map((key,i)=>[key,(r[categories[i]]-(prior?.[categories[i]] ?? 0n)).toString()])),
    };
    const snapshot = buildSnapshot({height,hash,historicalSupply:s,
      allowedSubsidySats:(scheduled-(height ? scheduledSupplySats(height-1) : 0n)).toString(),
      utxoCountDelta:{actual:Number(r.utxo_count-(prior?.utxo_count ?? 0n))}},previous,state,r.impossible_sats);
    return { ...snapshot,time:Number(r.time),medianTime:Number(r.median_time),
      classifierVersion:state.classifier_version,storageFormat:'lean-history-v1' };
  }
  commitBatch(blocks, readinessCheckedAt) {
    if (!blocks.length) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let state = this.state();
      let previous = state.last_height === null ? null : this.snapshot(state.last_height);
      for (const block of blocks) {
        validateStoredBlock(block,state);
        const s = block.historicalSupply;
        // Defer foreign keys until the totals row has been computed and inserted.
        this.db.exec('PRAGMA defer_foreign_keys=ON');
        for (const output of [...block.classifiedOutputs,...block.bip30Originals]) {
          if (!['genesis','core-excluded','proven-impossible-utxo','bip30-original'].includes(output.category)) throw new Error('Unknown output category');
          if (BigInt(output.valueSats)<0n) throw new Error('Negative classified value');
          if (['proven-impossible-utxo','bip30-original'].includes(output.category) && BigInt(output.valueSats)>0n) {
            this.track.run(block.height,hex(output.txid),output.vout,BigInt(output.valueSats),output.category);
          }
        }
        for (const input of block.spentOutpoints) {
          if (!Number.isSafeInteger(input.creationHeight)) throw new Error('Missing spent prevout creation height');
          this.spend.run(input.creationHeight,hex(input.txid),input.vout);
        }
        for (const output of block.bip30Overwrites ?? []) {
          const {changes} = this.overwrite.run(output.creationHeight,hex(output.txid),output.vout);
          if (output.creationHeight >= state.start_height) same(changes,1,'Tracked BIP30 original');
        }
        const tracked = this.impossible.get().value;
        const snapshot = buildSnapshot(block,previous,state,tracked);
        this.insert.run(block.height,hex(block.hash),block.time,block.medianTime,s.source.coreVersion,s.utxoCount,
          BigInt(s.utxoSupplySats),BigInt(s.cumulativeExcludedSats),...CATEGORY_KEYS.map(k=>BigInt(snapshot.rangeExclusions[k])),tracked);
        const unclaimedExample = BigInt(block.unclaimedRewardSats)>0n
          && this.db.prepare("SELECT COUNT(*) AS n FROM educational_events WHERE json_extract(detail_json,'$.unclaimedRewardSats') <> '0'").get().n < 16;
        if (block.height===0 || block.bip30Originals.length || block.bip30Overwrites?.length || unclaimedExample) {
          const { classifiedOutputs,spentOutpoints,...detail } = block;
          this.db.prepare('INSERT INTO educational_events VALUES(?,?)').run(block.height,JSON.stringify({
            ...detail,classifiedOutputs:classifiedOutputs.filter(o=>o.category==='genesis'),
          }));
        }
        this.db.prepare('UPDATE sync_state SET last_height=?,last_hash=?,last_readiness_check=?,last_commit_at=? WHERE id=1')
          .run(block.height,block.hash,readinessCheckedAt,new Date().toISOString());
        previous=snapshot; state=this.state();
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  rollbackTo() { throw new Error('Lean historical scans stop on reorganizations; automatic rollback is not enabled'); }
  close() { this.db.close(); }
}
