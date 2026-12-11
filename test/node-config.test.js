import test from 'node:test';
import assert from 'node:assert/strict';
import { rpcConfig, sshTarget } from '../src/node-config.js';

test('custom node settings support direct SSH login and nonstandard cookie/port', () => {
  assert.deepEqual(rpcConfig({ remoteUser: '', cookiePath: '/srv/core data/.cookie', rpcPort: '18332' }),
    { user: '', cookie: '/srv/core data/.cookie', port: 18332 });
  assert.equal(rpcConfig({ remoteUser: 'core-user' }).user, 'core-user');
});

test('invalid settings are rejected before starting an SSH process', () => {
  for (const remoteUser of ['-root', 'bitcoin;id', 'user name']) {
    assert.throws(() => rpcConfig({ remoteUser }), /remote user/);
  }
  for (const rpcPort of ['abc', 0, 65536, 8332.5]) {
    assert.throws(() => rpcConfig({ rpcPort }), /RPC port/);
  }
  for (const cookiePath of ['~/.bitcoin/.cookie', '/tmp/\n.cookie']) {
    assert.throws(() => rpcConfig({ cookiePath }), /absolute remote path/);
  }
});

test('SSH requires an explicit safe destination', t => {
  const prior = process.env.BTC_SSH_TARGET;
  t.after(() => {
    if (prior === undefined) delete process.env.BTC_SSH_TARGET;
    else process.env.BTC_SSH_TARGET = prior;
  });
  delete process.env.BTC_SSH_TARGET;
  assert.throws(() => sshTarget(), /Set BTC_SSH_TARGET/);
  process.env.BTC_SSH_TARGET = 'bitcoin.example';
  assert.equal(sshTarget(), 'bitcoin.example');
  assert.equal(sshTarget({ target: 'operator@other.example' }), 'operator@other.example');
  assert.throws(() => sshTarget({ target: '-option' }), /Unsafe SSH target/);
});
