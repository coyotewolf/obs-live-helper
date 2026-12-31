'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const { test } = require('node:test');

test('patched ws preserves Dashboard, manual audience requests and Discord RPC forwarding', { timeout: 30000 }, async () => {
  // Same test runs against source and the unpacked installer payload. All data
  // and sockets are disposable, loopback-only; no Spotify/Discord credentials.
  const root = path.resolve(process.env.OBS_TEST_APP_ROOT || path.resolve(__dirname, '..'));
  const fromApp = createRequire(path.join(root, 'package.json'));
  // Prevent a packaged run from silently falling back to source node_modules.
  assert.equal(fromApp.resolve('ws/package.json'), path.join(root, 'node_modules', 'ws', 'package.json'));
  const WS = fromApp('ws');
  assert.equal(fromApp('ws/package.json').version, '8.23.4');
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'obs-runtime-check-'));
  const fakeRpc = new WS.Server({ host: '127.0.0.1', port: 0 });
  const fakeReady = once(fakeRpc, 'listening');
  let app;
  let client;
  const oldListen = http.Server.prototype.listen;
  const wsModule = require.cache[fromApp.resolve('ws')];
  const oldWsExport = wsModule.exports;
  try {
    await fakeReady;
    const rpcPort = fakeRpc.address().port;
    const received = [];
    let upstreamClosed;
    fakeRpc.on('connection', (socket, req) => {
      assert.equal(req.headers.origin, 'https://streamkit.discord.com');
      assert.equal(req.url, '/?v=1');
      upstreamClosed = once(socket, 'close');
      socket.on('message', data => {
        const message = JSON.parse(data.toString());
        received.push(message);
        socket.send(JSON.stringify({ cmd: message.cmd, nonce: message.nonce, data: { ok: true } }));
      });
    });
    // Redirect the application's fixed Discord loopback destination to an
    // ephemeral test fixture, preserving the real WebSocket transport and API.
    class TestWebSocket extends WS {
      constructor(address, ...args) {
        super(typeof address === 'string' ? address.replace(/^ws:\/\/127\.0\.0\.1:6463(?=\/|\?|$)/, `ws://127.0.0.1:${rpcPort}`) : address, ...args);
      }
    }
    wsModule.exports = TestWebSocket;
    process.env.OBS_LIVE_HELPER_DATA_DIR = dataDir;
    process.env.ENABLE_PUBLIC_TUNNEL = 'false';
    process.env.PORT = '0';
    process.env.CLIENT_ID = '';
    process.env.ADMIN_TOKEN = 'test-admin-token';
    process.env.REQUEST_PIN = 'TEST01';
    // The real app listens on a LAN-capable socket by default; bind only to
    // loopback in this test, without changing the shipped listen semantics.
    http.Server.prototype.listen = function (port, ...args) {
      if (String(port) === '0') return oldListen.call(this, 0, '127.0.0.1', ...args);
      return oldListen.call(this, port, ...args);
    };
    app = fromApp('./server.js');
    http.Server.prototype.listen = oldListen;
    wsModule.exports = oldWsExport;
    if (!app.server.listening) await once(app.server, 'listening');
    const base = `http://127.0.0.1:${app.server.address().port}`;
    async function getJson(url, options) {
      const response = await fetch(base + url, options);
      assert.equal(response.status, 200);
      return response.json();
    }
    const dashboard = await fetch(base + '/html/dashboard.html');
    assert.equal(dashboard.status, 200);
    assert.match(await dashboard.text(), /dashboard-discord-extra\.js/);
    assert.equal((await fetch(base + '/html/request.html')).status, 200);
    const admin = await getJson('/api/request/admin-info');
    assert.equal(admin.ok, true);
    assert.equal(admin.pin, 'TEST01');
    assert.match(admin.qrDataUrl, /^data:image\/png;base64,/);
    const qr = await getJson('/api/request/qr-info');
    assert.equal(qr.ok, true);
    assert.match(qr.qrDataUrl, /^data:image\/png;base64,/);
    assert.equal(qr.adminToken, undefined);
    assert.equal((await getJson('/api/request/public-info?pin=TEST01')).ok, true);
    assert.deepEqual(await getJson('/api/spotify/status'), { authorized: false });
    const request = await getJson('/api/request/submit?pin=TEST01', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ track: { uri: 'spotify:track:test-track', name: 'Synthetic test fixture', artists: 'No external media' }, mode: 'play-now', requesterId: 'test-user' })
    });
    assert.equal(request.status, 'pending');
    const approved = await getJson('/api/request/approve', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'test-admin-token' },
      body: JSON.stringify({ id: request.request.id, mode: 'play-now' })
    });
    assert.equal(approved.request.status, 'interruption_approved');
    client = new WS(base.replace(/^http/, 'ws') + '/discord-rpc?v=1');
    await once(client, 'open');
    const response = once(client, 'message');
    client.send(JSON.stringify({ cmd: 'GET_CHANNEL', nonce: 'local-regression' }));
    const [msg] = await response;
    assert.deepEqual(JSON.parse(msg.toString()), { cmd: 'GET_CHANNEL', nonce: 'local-regression', data: { ok: true } });
    assert.deepEqual(received, [{ cmd: 'GET_CHANNEL', nonce: 'local-regression' }]);
    const closed = once(client, 'close');
    client.close(1000);
    await closed;
    if (upstreamClosed) await upstreamClosed;
  } finally {
    http.Server.prototype.listen = oldListen;
    wsModule.exports = oldWsExport;
    client?.terminate();
    for (const socket of fakeRpc.clients) socket.terminate();
    await new Promise(resolve => fakeRpc.close(resolve));
    if (app) await app.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
