import { ConnectionError } from "./connection-error.js";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runBitcoinCli } from "./bitcoin-node.js";
import { sshTarget } from "./node-config.js";

const exec = promisify(execFile);

/** One authenticated SSH connection shared by the pilot's bitcoin-cli calls. */
export async function openSshSession(options = {}) {
  options.signal?.throwIfAborted();
  const target = sshTarget(options);
  const directory = mkdtempSync(join(tmpdir(), "exact-supply-"));
  const controlPath = join(directory, "socket");
  try {
    await exec("ssh", ["-C", "-M", "-N", "-f", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
      "-o", "ControlPersist=60", "-o", `ControlPath=${controlPath}`, target], { signal: options.signal });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    if (options.signal?.aborted) throw options.signal.reason;
    throw new ConnectionError("SSH control connection could not start", { cause: error });
  }
  return {
    runner: (args) => runBitcoinCli(args, { ...options, target, controlPath }),
    async close() {
      try { await exec("ssh", ["-S", controlPath, "-O", "exit", target], { timeout: 10000 }); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    },
  };
}
