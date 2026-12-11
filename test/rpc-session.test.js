import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { openRpcSession, rpcParameters } from '../src/rpc-session.js';

function child() {
  const c = new EventEmitter();
  c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
  c.kill = () => c.emit('close', 0);
  return c;
}
test('bridge parameter types and read-only method whitelist', () => {
  assert.deepEqual(rpcParameters(['gettxoutsetinfo', 'none', '123', 'true']), ['none', 123, true]);
  assert.deepEqual(rpcParameters(['getblock', 'a'.repeat(64), '3']), ['a'.repeat(64), 3]);
  assert.throws(() => rpcParameters(['stop']), /not permitted/);
  assert.throws(() => rpcParameters(['getblockhash', 'no']), /numeric/);
});
test('coalesced bridge batches match out-of-order IDs and preserve exact values', async () => {
  const c = child(); const session = await openRpcSession({ target: "test-node", child: c });
  try {
    c.stdin.once('data', chunk => {
      const requests = JSON.parse(chunk);
      assert.equal(requests.length, 2);
      c.stdout.write(`{"rpcBytes":100,"responses":[{"id":${requests[1].id},"result":0.00000001},{"id":${requests[0].id},"result":9007199254740993}]}\n`);
    });
    assert.deepEqual(await Promise.all([session.runner(['getblockcount']), session.runner(['getblockcount'])]), ['9007199254740993', '0.00000001']);
    assert.equal(session.metrics.batches, 1);
  } finally { await session.close(); }
});
test('malformed IDs fail all pending calls; timeouts also close the session', async () => {
  for (const timeout of [false, true]) {
    const c = child(); const session = await openRpcSession({ target: "test-node", child: c, timeoutMs: 10 });
    try {
      if (!timeout) c.stdin.once('data', () => c.stdout.write('{"rpcBytes":1,"responses":[{"id":99,"result":0}]}\n'));
      await assert.rejects(session.runner(['getblockcount']), timeout ? /timed out/ : /response IDs/);
      await assert.rejects(session.runner(['getblockcount']), e => timeout ? e.connectionFailure === true : !e.connectionFailure);
    } finally { await session.close(); }
  }
});
test('RPC startup errors remain retryable without killing bridge', async () => {
  const c = child(); const session = await openRpcSession({ target: "test-node", child: c });
  try {
    c.stdin.on('data', chunk => {
      const [{ id }] = JSON.parse(chunk);
      c.stdout.write(JSON.stringify({ rpcBytes: 50, responses: [{ id, error: { code: -28, message: 'warming up' } }] }) + '\n');
    });
    await assert.rejects(session.runner(['getblockcount']), e => e.retryable === true && e.code === -28);
  } finally { await session.close(); }
});

test('remote Python projection preserves amounts and prevout heights, rejects mutating RPCs', async () => {
  const { execFileSync } = await import('node:child_process');
  const script = `
import importlib.util, io, json, tempfile
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('bridge', 'src/rpc-bridge.py')
b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
block = {'tx':[{'txid':'abc','vin':[{'txid':'def','vout':0,'prevout':{'height':7,'value':'1.0'},'txinwitness':['large']}],'vout':[{'n':0,'value':'0.00000001','scriptPubKey':{'hex':'6a','asm':'OP_RETURN'}}]}]}
compact=b.compact_block(block)
assert compact['tx'][0]['vout'][0]['value']=='0.00000001'
assert compact['tx'][0]['vin'][0]['prevout']=={'height':7}
assert 'txinwitness' not in compact['tx'][0]['vin'][0]
with patch.object(b.sys,'stdin',io.StringIO('[{"id":1,"method":"stop","params":[]}]\\n')), patch.object(b.sys,'stdout',io.StringIO()) as output:
 b.serve('/nonexistent-cookie')
 assert json.loads(output.getvalue())['retryable']==False
print('ok')
`;
  assert.equal(execFileSync('python3', ['-c', script], { encoding: 'utf8' }).trim(), 'ok');
});


test('bridge disconnections are recoverable, protocol errors are not, and abort closes pending calls',async()=>{
  for(const mode of ['disconnect','pipe','protocol','abort']){
    const c=child();const controller=new AbortController();const session=await openRpcSession({target:"test-node",child:c,signal:controller.signal});
    try{
      c.stdin.once('data',()=>{
        if(mode==='disconnect')c.emit('close',255);
        else if(mode==='pipe')c.stdout.emit('error',new Error('injected pipe failure'));
        else if(mode==='protocol')c.stdout.write('not-json\n');
        else controller.abort();
      });
      await assert.rejects(session.runner(['getblockcount']),e=>['disconnect','pipe'].includes(mode)?e.connectionFailure===true:mode==='abort'?e.name==='AbortError':!e.connectionFailure);
    }finally{await session.close();}
  }
});
