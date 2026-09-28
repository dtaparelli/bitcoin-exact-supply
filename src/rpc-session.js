import { ConnectionError } from "./connection-error.js";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseBitcoinJson } from "./bitcoin-node.js";
import { rpcConfig } from "./node-config.js";

const ALLOWED = new Set(["getblockhash", "getblock", "getblockstats", "gettxoutsetinfo",
  "getblockchaininfo", "getindexinfo", "getnetworkinfo", "getblockcount", "getblockheader"]);

export function rpcParameters(args) {
  const [method, ...values] = args;
  if (!ALLOWED.has(method)) throw new Error(`RPC method is not permitted: ${method}`);
  return values.map((value, i) => {
    if ((method === "getblockhash" && i === 0) || (method === "getblock" && i === 1)) {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid numeric RPC argument");
      return n;
    }
    if ((method === "gettxoutsetinfo" && i === 2) || (method === "getblockheader" && i === 1)) {
      if (String(value) !== "true" && String(value) !== "false") throw new Error("Invalid boolean RPC argument");
      return String(value) === "true";
    }
    if ((method === "getblockstats" && i === 0) || (method === "gettxoutsetinfo" && i === 1)) {
      return /^\d{1,10}$/.test(String(value)) ? Number(value) : String(value);
    }
    return value;
  });
}

/** One SSH process, one persistent localhost HTTP connection, coalesced batches. */
export async function openRpcSession(options = {}) {
  options.signal?.throwIfAborted();
  const target = options.target ?? process.env.BTC_SSH_TARGET ?? "your-node";
  if (!/^[A-Za-z0-9_.@:-]+$/.test(target) || target.startsWith("-")) throw new Error("Unsafe SSH target");
  const { user, cookie, port } = rpcConfig(options);
  const source = `BRIDGE_COOKIE_PATH = ${JSON.stringify(cookie)}\nBRIDGE_RPC_PORT = ${port}\n` + readFileSync(new URL("./rpc-bridge.py", import.meta.url), "utf8");
  const bootstrap = `import base64;exec(base64.b64decode("${Buffer.from(source).toString("base64")}"))`;
  const command = `${user ? `sudo -n -u ${user} ` : ""}python3 -u -c '${bootstrap}'`;
  const child = options.child ?? spawn("ssh", ["-T", "-C", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", target, command], { stdio: ["pipe", "pipe", "pipe"] });
  let nextId = 0;
  let scheduled = false;
  let dead = false;
  let terminalError;
  let queued = [];
  const pending = new Map();
  const batches = [];
  const metrics = { calls: 0, batches: 0, rpcBytes: 0, receivedBytes: 0 };
  const fail = (error) => {
    if (dead) return;
    dead = true; terminalError = error;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear(); queued = []; batches.length = 0;
  };
  child.on("error", () => fail(new ConnectionError("SSH RPC bridge could not start")));
  child.on("close", (code) => fail(new ConnectionError(`SSH RPC bridge closed (${code})`)));
  child.stdin.on("error", () => fail(new ConnectionError("SSH RPC bridge input closed")));
  // Drain diagnostics, but never forward remote process output into credential logs.
  child.stderr.on("error", () => fail(new ConnectionError("SSH RPC bridge diagnostics pipe failed")));
  child.stdout.on("error", () => fail(new ConnectionError("SSH RPC bridge output failed")));
  child.stderr.resume();
  child.stdout.on("data", (chunk) => { metrics.receivedBytes += Buffer.byteLength(chunk); });
  const onAbort = () => { fail(options.signal.reason); child.kill(); };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  child.once("close", () => options.signal?.removeEventListener("abort", onAbort));
  const lines = createInterface({ input: child.stdout });
  lines.on("error", () => fail(new ConnectionError("SSH RPC bridge output failed")));
  lines.on("close", () => fail(new ConnectionError("SSH RPC bridge output closed")));
  lines.on("line", (line) => {
    if (dead) return;
    try {
      const envelope = parseBitcoinJson(line);
      const ids = batches.shift();
      if (!ids) throw new Error("Unexpected RPC batch response");
      if (envelope.bridgeError) {
        for (const id of ids) {
          const p = pending.get(id); pending.delete(id); clearTimeout(p.timer);
          const error = envelope.retryable === true ? new ConnectionError(envelope.bridgeError) : new Error(envelope.bridgeError); p.reject(error);
        }
        return;
      }
      if (!Array.isArray(envelope.responses) || envelope.responses.length !== ids.length) throw new Error("Missing RPC responses");
      const byId = new Map(envelope.responses.map((r) => [r.id, r]));
      if (byId.size !== ids.length || ids.some((id) => !byId.has(id))) throw new Error("Mismatched RPC response IDs");
      metrics.rpcBytes += envelope.rpcBytes;
      for (const id of ids) {
        const p = pending.get(id); pending.delete(id); clearTimeout(p.timer);
        const response = byId.get(id);
        if (response.error) {
          const error = new Error(`RPC ${p.method}: ${response.error.message}`);
          error.code = response.error.code; error.retryable = error.code === -28;
          p.reject(error);
        } else if (!Object.hasOwn(response, "result")) {
          p.reject(new Error("RPC response is missing its result"));
        } else p.resolve(response.result);
      }
    } catch (error) { fail(error); child.kill(); }
  });
  const flush = () => {
    scheduled = false;
    if (dead) return;
    while (queued.length) {
      const batch = queued.splice(0, 32);
      batches.push(batch.map((r) => r.id)); metrics.batches++;
      child.stdin.write(`${JSON.stringify(batch)}\n`);
    }
  };
  const runner = (args) => {
    const params = rpcParameters(args);
    if (dead) return Promise.reject(terminalError);
    const id = ++nextId; metrics.calls++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { fail(new ConnectionError("SSH RPC bridge timed out")); child.kill(); }, options.timeoutMs ?? 180000);
      pending.set(id, { resolve, reject, timer, method: args[0] });
      queued.push({ jsonrpc: "1.0", id, method: args[0], params });
      if (!scheduled) { scheduled = true; queueMicrotask(flush); }
    });
  };
  return {
    runner, metrics,
    async close() {
      options.signal?.removeEventListener("abort", onAbort);
      fail(new ConnectionError("SSH RPC bridge closed"));
      lines.close();
      child.stdin.end();
      child.kill();
    },
  };
}
