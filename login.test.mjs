import assert from 'node:assert/strict';
import { secure } from './login.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'mctap-login-'));
const bin = join(dir, 'bin');
const WINDOWS = process.platform === 'win32';
const logins = join(dir, 'state', 'mctap');

let base;
let as; // the state of the fake login server, reset before each test
const freshState = () => ({
  metadata: {}, resource: {}, extraReply: {}, strayReply: false, // what a test changes
  requests: [], clients: {}, codes: {}, access: new Set(), refresh: new Set(), count: 0,
  needs: 'read', scope: undefined, expiresIn: 3600,
});

const json = (res, status, body, headers) => res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));

function issueTokens(scope) {
  const n = ++as.count;
  as.access = new Set([`access-${n}`]);
  as.refresh.add(`refresh-${n}`);
  as.scope = scope;
  return { access_token: as.badToken ?? `access-${n}`, refresh_token: `refresh-${n}`, token_type: 'bearer', expires_in: as.expiresIn, scope };
}

// The MCP server and its login server. It checks PKCE, redirect address, resource and client, and each code or refresh token works once.
const fake = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, base);
  const body = (await req.toArray()).join('');
  as.requests.push(pathname);
  if (pathname === '/.well-known/oauth-protected-resource/mcp' && as.resource) {
    return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['everything'], ...as.resource });
  }
  if (pathname === '/.well-known/oauth-authorization-server') {
    return json(res, 200, {
      issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
      code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'], ...as.metadata,
    });
  }
  if (pathname === '/register') {
    const client = JSON.parse(body);
    as.clients['client-1'] = { redirect: client.redirect_uris[0] };
    return json(res, 201, { client_id: 'client-1', ...client });
  }
  if (pathname === '/authorize') {
    const ask = Object.fromEntries(searchParams);
    as.codes['code-1'] = ask;
    if (as.strayReply) {
      await fetch(`${ask.redirect_uri}?code=stolen&state=guess&iss=${base}`);
      await fetch(`${new URL(ask.redirect_uri).origin}//`);
    }
    const back = new URL(ask.redirect_uri);
    for (const [name, value] of Object.entries({ code: 'code-1', state: ask.state, iss: base, ...as.extraReply })) {
      if (value !== undefined) back.searchParams.set(name, value);
    }
    return res.writeHead(302, { Location: back.href }).end();
  }
  if (pathname === '/token') {
    const form = Object.fromEntries(new URLSearchParams(body));
    if (form.resource !== `${base}/mcp`) return json(res, 400, { error: 'invalid_target' });
    const basic = req.headers.authorization && atob(req.headers.authorization.replace('Basic ', '')).split(':');
    if (basic && (form.client_id || basic[1] !== 'hush%2F')) return json(res, 401, { error: 'invalid_client' });
    const client = basic?.[0] ?? form.client_id;
    if (form.grant_type === 'refresh_token') {
      await new Promise(done => setTimeout(done, 100)); // long enough for parallel commands to collide
      if (!as.refresh.delete(form.refresh_token)) { as.refresh.clear(); return json(res, 400, { error: 'invalid_grant' }); }
      return json(res, 200, issueTokens(as.scope));
    }
    const ask = as.codes[form.code];
    delete as.codes[form.code];
    const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url');
    if (!ask || ask.code_challenge !== challenge || ask.redirect_uri !== form.redirect_uri || ask.client_id !== client) return json(res, 400, { error: 'invalid_grant' });
    return json(res, 200, issueTokens(ask.scope));
  }
  if (pathname !== '/mcp') return json(res, 404, {});
  if (!as.access.has(req.headers.authorization?.replace('Bearer ', ''))) {
    return json(res, 401, {}, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read"` });
  }
  if (!as.scope.split(' ').includes(as.needs)) {
    return json(res, 403, {}, { 'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${as.needs}"` });
  }
  const { id, method } = JSON.parse(body);
  json(res, 200, { jsonrpc: '2.0', id, result: method === 'server/discover'
    ? { supportedVersions: ['2026-07-28'] } : { content: [{ type: 'text', text: `scope: ${as.scope}` }] } });
});

before(async () => {
  await new Promise(done => fake.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${fake.address().port}`;
  // Stands in for the browser: opens the address and follows the redirect back to mctap.
  mkdirSync(bin);
  for (const name of ['xdg-open', 'open']) {
    writeFileSync(join(bin, name), `#!${process.execPath}\nfetch(process.argv[2]).catch(() => {});\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const config = JSON.stringify({
    demo: { url: `${base}/mcp` },
    registered: { url: `${base}/mcp`, oauth: { clientId: 'registered', clientSecret: '${SECRET}', scopes: 'read' } },
    token: { url: `${base}/mcp`, bearerTokenEnv: 'SECRET' },
  });
  writeFileSync(join(dir, 'one.json'), config);
  writeFileSync(join(dir, 'two.json'), config);
});
beforeEach(() => { as = freshState(); rmSync(logins, { recursive: true, force: true }); });
after(() => { fake.close(); rmSync(dir, { recursive: true }); });

const mctap = (args, config = 'one.json') => new Promise(done => {
  const child = execFile(process.execPath, [join(import.meta.dirname, 'mctap.mjs'), ...args], {
    env: { PATH: bin, WINDIR: bin, HOME: dir, XDG_STATE_HOME: join(dir, 'state'), MCTAP_CONFIG: join(dir, config), SECRET: 'hush/' }, timeout: 15_000,
  }, (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout: stdout.trim(), stderr: stderr.trim() }));
  // A script cannot stand in for the browser on Windows, so there the test opens the printed address itself.
  if (WINDOWS) child.stderr.on('data', text => { const address = /^http\S+$/m.exec(text)?.[0]; if (address) fetch(address).catch(() => {}); });
});
const call = (server = 'demo', config) => mctap([server, 'any', '{}'], config);
const savedText = () => readFileSync(join(logins, readdirSync(logins)[0]), 'utf8');
const refreshes = () => as.requests.filter(path => path === '/token').length;

test('only local servers can direct login requests to loopback', () => {
  for (const address of ['http://localhost:9000', 'https://127.0.0.1', 'https://[::1]', 'https://[::ffff:127.0.0.1]']) {
    assert.throws(() => secure(address, 'https://remote.example'), /loopback/);
    assert.equal(secure(address, base), address);
  }
});

test('rejects malformed access tokens without printing or saving them', async () => {
  as.badToken = 'hidden\nvalue';
  const { code, stderr } = await mctap(['demo', '--login']);
  assert.equal(code, 1);
  assert.match(stderr, /invalid OAuth access token/);
  assert.doesNotMatch(stderr, /hidden/);
  assert.equal((await mctap(['demo', '--logout'])).stdout, 'There was no login.');
});

test('logs in, keeps the login private, and uses it', async () => {
  const { code, stdout, stderr } = await mctap(['demo', '--login']);
  assert.deepEqual([code, stdout], [0, 'Logged in.']);
  assert.doesNotMatch(stderr, /access-|refresh-|code-1/);
  if (!WINDOWS) { // which has no such modes
    assert.equal(statSync(logins).mode & 0o777, 0o700);
    assert.equal(statSync(join(logins, readdirSync(logins)[0])).mode & 0o777, 0o600);
  }
  assert.equal((await call()).stdout, 'scope: read'); // what the 401 asked for, not everything on offer
});

test('without a login, says how to log in and does not start one', async () => {
  const { code, stderr } = await call();
  assert.equal(code, 1);
  assert.match(stderr, /HTTP 401[^]*mctap demo --login/);
  assert.deepEqual(as.requests, ['/mcp']);
});

test('parallel commands renew an expired login once', async () => {
  as.expiresIn = 0.001;
  await mctap(['demo', '--login']);
  as.expiresIn = 3600;
  as.requests = [];
  const results = await Promise.all(Array.from({ length: 6 }, () => call()));
  assert.deepEqual(results.map(({ stdout }) => stdout), Array(6).fill('scope: read'));
  assert.equal(refreshes(), 1);
});

test('renews a login the server rejects early, and says when that fails', async () => {
  await mctap(['demo', '--login']);
  as.access.clear();
  assert.equal((await call()).stdout, 'scope: read');
  as.access.clear();
  as.refresh.clear();
  assert.match((await call()).stderr, /login has expired; run: mctap demo --login/);
});

test('asks for a missing permission on top of the current ones at the next login', async () => {
  await mctap(['demo', '--login']);
  as.needs = 'write';
  assert.match((await call()).stderr, /lacks a permission: write/);
  await mctap(['demo', '--login']);
  assert.equal((await call()).stdout, 'scope: read write');
  await mctap(['demo', '--login']);
  assert.equal((await call()).stdout, 'scope: read write'); // logging in again does not lose it
});

test('uses a registered app without saving its secret', async () => {
  assert.equal((await mctap(['registered', '--login'])).stdout, 'Logged in.');
  assert.ok(!as.requests.includes('/register'));
  assert.doesNotMatch(savedText(), /hush/);
  as.access.clear();
  assert.equal((await call('registered')).stdout, 'scope: read');

  // Another app in the config, or none, must not use this app's login, or send its secret with it.
  for (const app of ['"clientId":"other",', '']) {
    writeFileSync(join(dir, 'one.json'), readFileSync(join(dir, 'two.json'), 'utf8').replace('"clientId":"registered",', app));
    as.requests = [];
    assert.match((await call('registered')).stderr, /HTTP 401/);
    assert.equal(refreshes(), 0);
  }
  writeFileSync(join(dir, 'one.json'), readFileSync(join(dir, 'two.json')));
});

test('keeps separate logins for each config file and server', async () => {
  await mctap(['demo', '--login']);
  assert.equal((await call('demo', 'two.json')).code, 1);
  assert.equal((await call('registered')).code, 1);
});

test('logs out', async () => {
  await mctap(['demo', '--login']);
  assert.match((await mctap(['demo', '--logout'])).stdout, /Logged out/);
  assert.deepEqual(readdirSync(logins), []);
  assert.equal((await call()).code, 1);
  assert.match((await mctap(['demo', '--logout'])).stdout, /no login/);
});

test('refuses a login when the config already has a token', async () => {
  assert.match((await mctap(['token', '--login'])).stderr, /already supplies credentials/);
});

test('ignores replies that do not match the login it started', async () => {
  as.strayReply = true;
  assert.equal((await mctap(['demo', '--login'])).stdout, 'Logged in.');
});

test('logs in to an older server that writes its address with a slash at the end', async () => {
  Object.assign(as, { resource: undefined, metadata: { issuer: `${base}/` }, extraReply: { iss: `${base}/` } });
  assert.equal((await mctap(['demo', '--login'])).stdout, 'Logged in.');
  assert.equal((await call()).stdout, 'scope: read');
});

for (const [name, change, reason] of [
  ['a reply from another login server', { extraReply: { iss: 'https://evil.example' } }, /expected login server/],
  ['a reply that hides its login server', { extraReply: { iss: undefined } }, /expected login server/],
  ['details of another login server', { metadata: { issuer: 'https://evil.example' } }, /belong to https:\/\/evil/],
  ['a login server without PKCE', { metadata: { code_challenge_methods_supported: undefined } }, /PKCE/],
  ['an unencrypted login server', { metadata: { token_endpoint: 'http://evil.example/token' } }, /insecure address/],
  ['login details for another server', { resource: { resource: 'https://evil.example/mcp' } }, /for another server/],
  ['a login the user declined', { extraReply: { code: undefined, error: 'access_denied' } }, /access_denied/],
]) {
  test(`refuses ${name}`, async () => {
    Object.assign(as, change);
    const { code, stderr } = await mctap(['demo', '--login']);
    assert.equal(code, 1);
    assert.match(stderr, reason);
    assert.ok(!as.requests.includes('/token'));
  });
}
