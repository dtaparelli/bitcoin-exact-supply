// Connection settings contain paths and account names, never RPC credentials.
export function rpcConfig(options = {}) {
  const user = options.remoteUser ?? process.env.BTC_REMOTE_USER ?? "bitcoin";
  const cookie = options.cookiePath ?? process.env.BTC_COOKIE_PATH ?? "/var/lib/bitcoin/.cookie";
  const port = Number(options.rpcPort ?? process.env.BTC_RPC_PORT ?? 8332);
  if (user && !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(user)) throw new Error("Invalid remote user");
  if (!cookie.startsWith("/") || /[\x00\r\n]/.test(cookie)) throw new Error("Cookie path must be an absolute remote path");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid RPC port");
  return { user, cookie, port };
}
