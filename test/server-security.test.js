'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');

async function start(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-sec-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, '');
  const svc = new TredyeFlowService({
    dryRun: true,
    dbPath: path.join(dir, 'flow.db'),
    envPath,
    upstox: { apiKey: 'k', apiSecret: 's', redirectUri: 'http://localhost:4600/api/upstox/callback', accessToken: 'tok', tokenFile: path.join(dir, 'u.json'), instrumentsFile: path.join(dir, 'i.json') },
  });
  const { server } = createDashboardServer(svc);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    svc.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port } = server.address();
  // raw http, because fetch will not send a made-up Origin or Sec-Fetch-Site
  const send = (method, url, headers = {}, body = '') =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: url, method, agent: false, headers }, res => {
        let text = '';
        res.on('data', d => (text += d));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  return { svc, port, send };
}

test('Security: another website cannot send writes, the dashboard and local tools can', async t => {
  const { svc, port, send } = await start(t);
  let disconnects = 0;
  svc.disconnectUpstox = () => { disconnects++; return {}; };
  const url = '/api/upstox/disconnect';
  for (const headers of [
    { Origin: 'https://evil.example' },
    { Origin: 'null' },
    { Origin: `http://localhost:${port}` }, // the page was opened as 127.0.0.1: a different origin
    { 'Sec-Fetch-Site': 'cross-site' },
    { 'Sec-Fetch-Site': 'same-site' }, // another app on localhost
  ]) assert.strictEqual((await send('POST', url, headers)).status, 403, JSON.stringify(headers));
  assert.strictEqual(disconnects, 0);

  assert.strictEqual((await send('POST', url, { Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  assert.strictEqual((await send('POST', url)).status, 200, 'curl');
  assert.strictEqual(disconnects, 2);
});

test('Security: the Upstox login callback needs the state this app sent, once', async t => {
  const { svc, send } = await start(t);
  const codes = [];
  svc.upstox.exchangeCode = async code => { codes.push(code); return { user_id: 'U' }; };
  const state = new URL(svc.upstox.getAuthUrl()).searchParams.get('state');
  assert.match(state, /^[0-9a-f]{32}$/);
  for (const q of ['code=x', 'code=x&state=tredye_upstox', 'code=x&state=']) {
    assert.strictEqual((await send('GET', `/api/upstox/callback?${q}`)).status, 400, q);
  }
  assert.deepStrictEqual(codes, []);
  // Upstox sends the browser here from its own site, so a cross-site GET must work
  const ok = await send('GET', `/api/upstox/callback?code=good&state=${state}`, { 'Sec-Fetch-Site': 'cross-site' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual((await send('GET', `/api/upstox/callback?code=again&state=${state}`)).status, 400, 'used state');
  assert.deepStrictEqual(codes, ['good']);
});

test('Security: headers, https-only MCP address, and no HTML in broker names', async t => {
  const { svc, send } = await start(t);
  const page = await send('GET', '/');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self'/);
  assert.strictEqual(page.headers['x-content-type-options'], 'nosniff');

  svc.updateZerodhaMcpConfig = () => ({ ok: true }); // only the address check is under test
  const setUrl = mcpUrl => send('POST', '/api/zerodha/config', { 'Content-Type': 'application/json' }, JSON.stringify({ mcpUrl }));
  assert.strictEqual((await setUrl('http://mcp.example.com/mcp')).status, 400);
  assert.strictEqual((await setUrl('http://localhost:8080/mcp')).status, 200);
  assert.strictEqual((await setUrl('https://mcp.kite.trade/mcp')).status, 200);

  svc.upstox.fetchOneDayCandlesBatch = async () => new Map(); // no network
  svc.state.allRanked = [{ symbol: 'M&M', name: 'M&M <img src=x onerror="alert(1)">', sector: '<b>Auto', side: 'BULL', chg_pct: 1, ltp: 10 }];
  const snap = JSON.stringify(await svc.getOrderBlockFunnelSnapshot({}));
  assert.ok(snap.includes('M&M img src=x'), 'the name is there');
  assert.ok(!/[<>]/.test(snap), 'without HTML');
});
