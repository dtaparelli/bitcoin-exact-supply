"""Read-only, line-framed RPC bridge. Runs in memory on the Pi over SSH."""
import base64
import http.client
import json
import sys

ALLOWED = {"getblockhash", "getblock", "getblockstats", "gettxoutsetinfo",
           "getblockchaininfo", "getindexinfo", "getnetworkinfo", "getblockcount", "getblockheader"}


def compact_block(block):
    """Retain every field consumed by readBlock, without witness/ASM duplication."""
    result = {k: v for k, v in block.items() if k != "tx"}
    result["tx"] = []
    for tx in block["tx"]:
        inputs = []
        for vin in tx["vin"]:
            item = {k: vin[k] for k in ("txid", "vout", "coinbase", "prevout") if k in vin}
            if "prevout" in item:
                item["prevout"] = {"height": item["prevout"]["height"]}
            inputs.append(item)
        outputs = [{"n": out["n"], "value": out["value"],
                    "scriptPubKey": {"hex": out["scriptPubKey"]["hex"]}}
                   for out in tx["vout"]]
        result["tx"].append({"txid": tx["txid"], "vin": inputs, "vout": outputs})
    return result


def serve(cookie_path="/var/lib/bitcoin/.cookie", port=8332, compact=True):
    connection = None
    for line in sys.stdin:
        try:
            requests = json.loads(line)
            if not isinstance(requests, list) or not 1 <= len(requests) <= 32:
                raise ValueError("Invalid batch size")
            if any(r.get("method") not in ALLOWED for r in requests):
                raise ValueError("RPC method is not permitted")
            if any(not isinstance(r.get("params"), list) or not isinstance(r.get("id"), int) for r in requests):
                raise ValueError("Invalid request envelope")
            # Never emit credentials or send them through SSH to the Mac.
            with open(cookie_path, "r", encoding="ascii") as cookie_file:
                cookie = cookie_file.read().strip()
            authorization = "Basic " + base64.b64encode(cookie.encode("ascii")).decode("ascii")
            if connection is None:
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=120)
            connection.request("POST", "/", json.dumps(requests),
                               {"Authorization": authorization, "Content-Type": "application/json"})
            response = connection.getresponse()
            body = response.read()
            if response.status != 200:
                raise RuntimeError("Local RPC HTTP status %d" % response.status)
            # Bitcoin amounts stay decimal strings; never round through floats.
            results = json.loads(body, parse_float=str)
            methods = {r["id"]: r for r in requests}
            if compact:
                for item in results:
                    if not item.get("error") and methods[item["id"]]["method"] == "getblock" and isinstance(item["result"], dict) and methods[item["id"]]["params"][1:] in ([2], [3]):
                        item["result"] = compact_block(item["result"])
            print(json.dumps({"responses": results, "rpcBytes": len(body)}, separators=(",", ":")), flush=True)
        except Exception as error:
            if connection is not None:
                connection.close()
                connection = None
            # Only a fixed message crosses the boundary; exception text might
            # expose local configuration. No wallet/mutating RPCs are accepted.
            print(json.dumps({"bridgeError": "Local RPC bridge failed", "retryable": isinstance(error, (OSError, http.client.HTTPException))}), flush=True)
    if connection is not None:
        connection.close()


if __name__ == "__main__":
    serve(globals().get("BRIDGE_COOKIE_PATH", "/var/lib/bitcoin/.cookie"),
          globals().get("BRIDGE_RPC_PORT", 8332))
