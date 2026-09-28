#!/usr/bin/env node
import { parseArgs } from "node:util";
import { scanWithRecovery } from "./resilient-scan.js";

let controller;
let stop;
try {
  const { values } = parseArgs({ options: {
    db: { type: "string", default: "data/full-history.sqlite" }, start: { type: "string", default: "0" }, end: { type: "string" },
    batch: { type: "string", default: "10" }, "max-batches": { type: "string" },
    transport: { type: "string", default: "rpc" }, storage: { type: "string", default: "lean" }, reorg: { type: "string" },
    "max-reorg-depth": { type: "string", default: "1000" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("Usage: node src/scan-cli.js [--db FILE] [--start HEIGHT] [--end HEIGHT] [--batch 10] [--max-batches 1] [--storage lean|audit] [--transport rpc|cli] [--reorg rollback|stop] [--max-reorg-depth 1000]\nDefaults: --db data/full-history.sqlite --start 0 --batch 10 --storage lean --transport rpc\nWithout --end, capture the ready node tip once per command and stop there; reconnections retain that target.");
  } else {
    if (!values.db) throw new Error("--db must not be empty");
    controller = new AbortController();
    stop = () => { console.error("Stopping; the uncommitted batch will be discarded."); controller.abort(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (!["rpc", "cli"].includes(values.transport)) throw new Error("Invalid transport");
    const result = await scanWithRecovery(values.start, values.end, Number(values.batch), {
      dbPath: values.db, maxBatches: values["max-batches"] === undefined ? undefined : Number(values["max-batches"]),
      storage: values.storage, reorgPolicy: values.reorg, maxReorgDepth: Number(values["max-reorg-depth"]),
      transport: values.transport, signal: controller.signal,
      onProgress: (event) => console.log(JSON.stringify(event)),
    });
    console.log(JSON.stringify(result));
    if (result.status === "interrupted") process.exitCode = 130;
  }
} catch (error) {
  console.error(`Import failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (stop) {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
