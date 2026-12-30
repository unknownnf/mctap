import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseJson } from './client.mjs';

const dir = mkdtempSync(join(tmpdir(), 'mctap-'));
const config = join(dir, 'config.json');
const standard = join(dir, 'standard.json'); // in the format other MCP clients use
const seen = []; // every request that reached the fake server

const tool = (name, properties = {}) => ({ name, description: `${name}.`, inputSchema: { properties }, outputSchema: { title: 'Answer' } });
const PNG = Buffer.from('fake image').toString('base64');

// An old server: it needs the handshake.
const results = {
  initialize: () => ({ protocolVersion: '2025-06-18' }),
  'tools/list': ({ cursor }) => cursor
    ? { tools: [{ name: 'second', description: 'Second tool.', inputSchema: {} }] }
    : { tools: [{ name: 'echo', description: 'Echo it. More text.', inputSchema: { properties: { a: {}, b: {} } } }], nextCursor: 'p2' },
  'tools/call': ({ name, arguments: input }) => ['echo', 'lookup'].includes(name)
    ? { content: [{ type: 'text', text: 'ignored' }], structuredContent: input }
    : { isError: true, content: [{ type: 'text', text: 'it broke' }] },
};

// A server without the handshake: it checks the metadata and headers that every request must carry.
const modernResults = {
  'server/discover': () => ({ supportedVersions: ['2026-07-28'] }),
  'tools/list': () => ({ tools: [tool('query', { region: { 'x-mcp-header': 'Region' } }), tool('ask'), tool('picture'), tool('hidden')] }),
  'tools/call': ({ name, arguments: input }) => ({
    query: { content: [], structuredContent: input },
    big: { content: [{ type: 'text', text: '{"id":12345678901234567891}' }] },
    ask: { resultType: 'input_required', inputRequests: {} },
    picture: { content: [{ type: 'text', text: 'here' }, { type: 'image', mimeType: 'image/png', data: PNG }] },
  })[name],
  'resources/list': () => ({ resources: [{ uri: 'memo://1', name: 'memo', description: 'A memo. Long.' }] }),
  'resources/read': ({ uri }) => ({ contents: [{ uri, text: 'remember' }] }),
};
function answerModern(headers, { id, method, params }) {
  const failed = (status, code, message, data) => ({ status, reply: { jsonrpc: '2.0', id, error: { code, message, data } } });
  if (!modernResults[method]) return failed(404, -32601, `no method ${method}`);
  const version = params._meta?.['io.modelcontextprotocol/protocolVersion'];
  if (version !== '2026-07-28' || headers['mcp-protocol-version'] !== version) return failed(400, -32022, 'bad version', { supported: ['2026-07-28'] });
  const sent = headers['mcp-param-region'];
  const encoded = /^=\?base64\?(.*)\?=$/.exec(sent)?.[1];
  const region = encoded ? Buffer.from(encoded, 'base64').toString() : sent;
  if (headers['mcp-method'] !== method || headers['mcp-name'] !== (params.name ?? params.uri) || region !== params.arguments?.region) {
    return failed(400, -32020, 'header mismatch');
  }
  return { status: 200, reply: { jsonrpc: '2.0', id, result: { resultType: 'complete', ...modernResults[method](params) } } };
}

// Answers like a real MCP server: tool calls as an event stream, the rest as JSON.
const fake = createServer(async (req, res) => {
  if (req.method === 'DELETE') {
    seen.push({ method: 'DELETE', headers: req.headers });
    return res.writeHead(204).end();
  }
  const body = parseJson((await req.toArray()).join('')); // so the fake server does not round numbers itself
  seen.push({ path: req.url, method: body.method, tool: body.params?.name, headers: req.headers });
  if (req.url === '/cycle' && body.method === 'tools/list') {
    const nextCursor = body.params.cursor === 'a' ? 'b' : 'a';
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [], nextCursor } }));
  }
  if (req.url === '/redirect') return res.writeHead(307, { Location: '/elsewhere' }).end();
  if (req.url === '/modern') {
    const { status, reply } = answerModern(req.headers, body);
    if (status === 400 && body.params.arguments?.region === 'late') await new Promise(done => setTimeout(done, 200));
    return res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
  }
  if (req.url === '/future') {
    return res.writeHead(400).end(JSON.stringify({ id: body.id, error: { code: -32022, message: 'no', data: { supported: ['2030-01-01'] } } }));
  }
  if (req.url === '/slow') return; // never answers
  if (req.url === '/flaky' && seen.length === 1) return req.socket.destroy(); // only the first connection fails
  if (req.url.startsWith('/denied')) return res.writeHead(401).end('token expired');
  if (body.method === 'tools/call' && body.params.name === 'plain') {
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'Created' }] } }));
  }
  if (body.method === 'tools/call' && body.params.name === 'fetch') {
    const metadata = '{"document":{"id":12345678901234567891,"title":"Title","url":"link"},"breadcrumb":[]}';
    const content = [metadata, '# Markdown body'].map(text => ({ type: 'text', text }));
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content } }));
  }
  if ((body.method === 'tools/call' && body.params.name === 'invalidParams') ||
      (body.method === 'initialize' && req.url === '/bad-init') ||
      (body.method === 'resources/read' && body.params.uri === 'invalid')) {
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'private argument' } }));
  }
  if (req.url === '/embedded' && body.method === 'tools/call') {
    const count = seen.filter(r => r.method === 'tools/call').length;
    if (count === 1 && body.params.arguments.transport) return res.writeHead(429, { 'Retry-After': '0' }).end();
    if (count === 1 || body.params.arguments.transport) {
      const text = "Error calling tool 'echo': HTTP 429: Too Many Requests";
      const result = { isError: true, content: [{ type: 'text', text }] };
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    }
  }
  if (req.url === '/busy') return res.writeHead(429, { 'Retry-After': '120' }).end();
  if (req.url === '/rotate' && req.headers.authorization === 'Bearer old') {
    writeFileSync(join(dir, 'token'), 'new\n');
    return res.writeHead(401).end();
  }
  if (req.url === '/limit' && body.method === 'tools/call' && seen.filter(r => r.method === 'tools/call').length === 2) {
    return res.writeHead(429, { 'Retry-After': '0' }).end();
  }
  if (body.id === undefined) return res.writeHead(202).end();
  if (!results[body.method]) return res.writeHead(400).end('Bad Request: no session');
  const reply = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: results[body.method](body.params) });
  const stream = body.method === 'tools/call';
  res.writeHead(200, { 'Content-Type': stream ? 'text/event-stream' : 'application/json', 'Mcp-Session-Id': 's1' });
  // Its own request has the id of the reply that follows.
  if (stream) res.write(`: ping\n\ndata: {"id":${body.id},"method":"ping"}\n\nevent: message\ndata: ${reply}\n\n`); // and leaves it open, as some servers do
  else res.end(reply);
});

// A local server. MODE picks how it treats a client that does not start with the handshake, and how it exits.
const LOCAL = `
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync('starts', process.pid + '\\n');
const { MODE } = process.env;
if (MODE === 'crash') { console.error('no database'); process.exit(3); }
if (MODE === 'stubborn') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
console.log('starting up');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = body => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
  if (method === 'server/discover') {
    if (MODE === 'modern') return reply({ result: { resultType: 'complete', supportedVersions: ['2026-07-28'] } });
    return reply({ error: { code: -32601, message: 'unknown method' } });
  }
  if (method === 'initialize') return reply(MODE === 'modern' ? { error: { code: -32601, message: 'no handshake' } } : { result: { protocolVersion: '2025-06-18' } });
  // Asks for a sign of life before it answers, with a character in the text that some line readers split at.
  if (method === 'tools/call' && params.name === 'pings') {
    globalThis.asked = id;
    return console.log('{"jsonrpc":"2.0","id":"p","method":"ping"}');
  }
  if (id === 'p' && result) return console.log(JSON.stringify({ id: globalThis.asked, result: { content: [{ type: 'text', text: 'a\\u2028b' }] } }));
  if (method === 'tools/call' && params.name === 'mutate') {
    appendFileSync('mutations', 'x');
    return reply({ error: { code: -32020, message: 'its own error' } });
  }
  if (method === 'tools/call' && params.name === 'crash') {
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit' }); // a helper that keeps the output open
    return setTimeout(() => process.exit(1), 50);
  }
  if (method === 'tools/call' && params.name === 'permitted') return reply({ result: { content: [{ type: 'text', text: 'not yours' }], structuredContent: false } });
  if (method === 'tools/call' && params.name === 'count') {
    globalThis.calls = (globalThis.calls ?? 0) + 1;
    return reply({ result: { content: [{ type: 'text', text: 'call ' + globalThis.calls }] } });
  }
  if (method === 'tools/call') reply({ result: { content: [{ type: 'text', text: JSON.stringify({ args: params.arguments, env: process.env, argv: process.argv.slice(2) }) }] } });
});
`;

// Arguments that cmd.exe would change or run if they were not escaped.
const TRICKY = ['a b', '', '"quoted"', '%PATH%', 'a&echo b', '^', '!x!', 'back\\', 'x\\"y', '(1|2)>3', '-y', '@scope/name'];

let base;
before(async () => {
  await new Promise(done => fake.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${fake.address().port}`;
  const headers = { Authorization: 'Bearer ${TEST_TOKEN}' };
  const at = (path, more) => ({ url: `${base}/${path}`, ...more });
  writeFileSync(config, JSON.stringify({ demo: at('mcp', { headers }), moved: at('redirect', { headers }) }));
  writeFileSync(join(dir, 'local.mjs'), LOCAL);
  mkdirSync(join(dir, 'a folder (1)'));
  writeFileSync(join(dir, 'a folder (1)', 'tool.cmd'), `@"${process.execPath}" "%~dp0..\\local.mjs" %*\r\n`);
  const local = MODE => ({ command: process.execPath, args: ['local.mjs'], env: { MODE, GIVEN: '${TEST_TOKEN}' } });
  writeFileSync(standard, JSON.stringify({ mcpServers: {
    modern: at('modern', { type: 'http', bearerTokenEnv: 'TEST_TOKEN', blockedTools: ['hidden'] }),
    only: at('modern', { allowedTools: ['query'] }),
    sse: at('mcp', { type: 'sse' }), ws: at('mcp', { type: 'ws' }), helper: at('mcp', { type: 'http', headersHelper: 'print-token' }),
    metadata: at('mcp', { oauth: { authServerMetadataUrl: 'https://auth.example/' } }), flaky: at('flaky'),
    number: { command: 'node', env: { PORT: 8080 } },
    typo: at('modern', { allowedTools: 'query' }),
    fallback: { url: '${UNSET_URL:-' + base + '/mcp}' },
    future: at('future'), slow: at('slow'), denied: at('denied'),
    rotate: at('rotate', { bearerTokenFile: 'token' }), limit: at('limit'), busy: at('busy'), embedded: at('embedded'),
    fixed: at('denied', { bearerTokenEnv: 'TEST_TOKEN' }),
    'local-old': local('old'), 'local-modern': local('modern'),
    'local-stubborn': local('stubborn'), 'local-crash': local('crash'),
    'local-cmd': { command: './a folder (1)/tool', args: TRICKY },
    'local-missing': { command: 'mctap-no-such-command' },
  } }));
});
after(() => { fake.close(); fake.closeAllConnections(); rmSync(dir, { recursive: true, maxRetries: 5, retryDelay: 500 }); });

function mctap(args, env = { TEST_TOKEN: 'secret' }, input = '') {
  seen.length = 0;
  return new Promise(done => {
    const child = execFile(process.execPath, [join(import.meta.dirname, 'mctap.mjs'), ...args],
      { env: { MCTAP_CONFIG: config, ...env }, timeout: 15_000 },
      (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.stdin.end(input);
  });
}
const withStandard = (args, input) => mctap(args, { MCTAP_CONFIG: standard, TEST_TOKEN: 'secret', OTHER_SECRET: 'x' }, input);

test('lists servers, then tool names from every page', async () => {
  assert.equal((await mctap([])).stdout, 'demo\nmoved');
  assert.equal((await mctap(['demo'])).stdout, 'echo\nsecond');
});

test('finds tools by part of their name or description, ignoring case', async () => {
  assert.equal((await mctap(['demo', 'ECH'])).stdout, 'echo(a?, b?)  Echo it.');
  assert.equal((await mctap(['demo', 'more TEXT'])).stdout, 'echo(a?, b?)  Echo it.');
  assert.equal((await mctap(['demo', 'o'])).stdout, 'echo(a?, b?)  Echo it.\nsecond()  Second tool.');
  assert.deepEqual(await mctap(['demo', 'nothing']),
    { code: 1, stdout: '', stderr: 'mctap demo: no tool matches "nothing"; to list the names, run: mctap demo' });
});

test('never turns a partial name into a call', async () => {
  assert.equal((await mctap(['demo', 'ech', '{}'])).code, 1);
  assert.deepEqual(seen.filter(({ method }) => method === 'tools/call').map(({ tool }) => tool), ['ech']);
});

test('brief discovery and projections leave calls explicit', async () => {
  assert.equal((await mctap(['demo', 'echo'])).stdout, 'echo(a?, b?)  Echo it.');
  assert.match((await mctap(['demo', 'ECH', '--full'])).stdout, /Arguments:/);
  assert.equal((await mctap(['demo', 'echo', '--brief', '--full'])).code, 1);
  assert.equal((await mctap(['demo', 'echo', '{}', '--full'])).code, 1);
  assert.equal((await mctap(['demo', 'echo', '--brief'])).stdout, 'echo(a?, b?)  Echo it.');
  assert.ok(!seen.some(r => r.method === 'tools/call'));
  assert.equal((await mctap(['demo', 'echo', '{"a":1,"b":2}', '--fields', 'a'])).stdout, '{"a":1}');
});

test('a rotated credential recovers a 401 while a fixed credential fails once', async () => {
  writeFileSync(join(dir, 'token'), 'old');
  const result = await withStandard(['rotate', 'echo', '{}', '--stats']);
  assert.equal(result.stdout, '{}');
  assert.equal(JSON.parse(result.stderr).authRetries, 1);
  assert.equal(seen[1].headers.authorization, 'Bearer new');
  assert.match((await withStandard(['fixed'])).stderr, /bearerTokenEnv/);
  assert.equal(seen.length, 1);
});

test('projects Outline metadata while preserving the original script value', async () => {
  const result = await mctap(['demo', 'fetch', '{}', '--fields', 'id,title']);
  assert.equal(result.stdout, '{"id":12345678901234567891,"title":"Title"}');
  const script = 'const raw = await fallback.fetch(); console.log(raw.endsWith("# Markdown body"), mctap.pick(raw, "url").url)';
  assert.equal((await withStandard(['--run', '-'], script)).stdout, 'true link');
});

test('embedded Plane limits retry only on request and share the HTTP retry budget', async () => {
  const args = ['embedded', 'echo'];
  assert.match((await withStandard([...args, '{}'])).stderr, /HTTP 429/);
  const recovered = await withStandard([...args, '{}', '--retries', '1', '--stats']);
  assert.equal(recovered.stdout, '{}');
  const stats = JSON.parse(recovered.stderr);
  assert.deepEqual([stats.calls, stats.rateRetries, stats.failures], [1, 1, 0]);
  const stopped = await withStandard([...args, '{"transport":true}', '--retries', '1']);
  assert.match(stopped.stderr, /HTTP 429/);
  assert.equal(seen.filter(r => r.method === 'tools/call').length, 2);
});

test('a Retry-After beyond the timeout stops discovery without a fallback handshake', async () => {
  const result = await withStandard(['busy', '--retries', '2']);
  assert.match(result.stderr, /HTTP 429.*Retry-After: 120/);
  assert.equal(seen.length, 1);
});

test('only the limited request retries and stats exclude payloads', async () => {
  const script = `
    const rows = [];
    await mctap.each([1, 2], async id => rows.push(await limit.echo({ id, private: 'hidden' })));
    console.log(JSON.stringify(mctap.pick(rows, 'id')));
  `;
  const stopped = await withStandard(['--run', '-', '--stats'], script);
  assert.match(stopped.stderr, /index 1 of 2.*HTTP 429/);
  assert.equal(JSON.parse(stopped.stderr.split('\n').at(-1)).failures, 1);
  const { stdout, stderr } = await withStandard(['--run', '-', '--retries', '1', '--stats'], script);
  assert.equal(stdout, '[{"id":1},{"id":2}]');
  assert.doesNotMatch(stderr, /hidden|secret/);
  const stats = JSON.parse(stderr);
  assert.equal(stats.stdoutBytes, Buffer.byteLength(stdout + '\n'));
  assert.ok(stats.replyBytes > stats.stdoutBytes);
  assert.deepEqual([stats.calls, stats.rateRetries, stats.failures], [2, 1, 0]);
  assert.equal(seen.filter(r => r.method === 'tools/call').length, 3);
  const resumed = await withStandard(['--run', '-'], 'await mctap.each([1, 2], async id => console.log((await limit.echo({id})).id), 1)');
  assert.equal(resumed.stdout, '2');
});

test('shows one tool without calling it, in a form jq rejects', async () => {
  const { stdout } = await mctap(['demo', 'echo', '--full']);
  assert.match(stdout, /^Not called\.[^]*Echo it\. More text\.[^]*"properties"/);
  assert.throws(() => JSON.parse(stdout));
  assert.ok(!seen.some(({ method }) => method === 'tools/call'));
});

test('calls a tool with the credentials and session', async () => {
  assert.equal((await mctap(['demo', 'echo', '{"a":1}'])).stdout, '{"a":1}');
  const { headers } = seen.find(({ method }) => method === 'tools/call');
  assert.deepEqual([seen.at(-1).method, seen.at(-1).headers['mcp-session-id']], ['DELETE', 's1']);
  assert.equal(headers.authorization, 'Bearer secret');
  assert.equal(headers['mcp-session-id'], 's1');
  assert.equal(headers['mcp-protocol-version'], '2025-06-18');
});

test('a failed tool exits 1 with the reason on stderr', async () => {
  assert.deepEqual(await mctap(['demo', 'broken', '{}']), { code: 1, stdout: '', stderr: 'mctap demo: it broke' });
});

test('sends nothing when a credential is missing or the JSON is invalid', async () => {
  assert.deepEqual(await mctap(['demo'], {}), { code: 1, stdout: '', stderr: 'mctap demo: TEST_TOKEN is not set' });
  assert.equal(seen.length, 0);
  const invalid = await mctap(['demo', 'echo', '{a:1}']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /the arguments are not valid JSON/);
  assert.equal(seen.length, 0);
});

test('never follows a redirect', async () => {
  assert.equal((await mctap(['moved'])).code, 1);
  assert.deepEqual(seen.map(({ path }) => path), ['/redirect']);
});

test('uses a server without the handshake', async () => {
  assert.equal((await withStandard(['modern'])).stdout, 'query\nask\npicture');
  assert.deepEqual(seen.map(({ method }) => method), ['server/discover', 'tools/list']);
  assert.equal(seen[0].headers.authorization, 'Bearer secret');
});

test('repeats arguments as headers when the tool asks for it', async () => {
  assert.equal((await withStandard(['modern', 'query', '{"region":"Zürich"}'])).stdout, '{"region":"Zürich"}');
});

test('explains what it cannot do and what the server refused', async () => {
  assert.match((await withStandard(['modern', 'ask', '{}'])).stderr, /asked for user input/);
  assert.match((await withStandard(['future'])).stderr, /newer protocol versions: 2030-01-01/);
  assert.match((await withStandard(['denied'])).stderr, /HTTP 401 token expired/);
});

test('reads arguments from stdin', async () => {
  assert.equal((await withStandard(['modern', 'query', '-'], '{"region":"é"}')).stdout, '{"region":"é"}');
});

test('hides tools the config does not allow, and refuses to call them before connecting', async () => {
  assert.equal((await withStandard(['only'])).stdout, 'query');
  assert.equal((await withStandard(['only', 'QUE'])).stdout, 'query(region?)  query.');
  assert.match((await withStandard(['modern', 'hidden'])).stderr, /no tool matches/);
  for (const args of [['modern', 'hidden', '{}'], ['only', 'ask', '{}'], ['typo', 'query', '{}']]) {
    assert.equal((await withStandard(args)).code, 1);
    assert.equal(seen.length, 0);
  }
});

test('lists and reads resources', async () => {
  assert.equal((await withStandard(['modern', '--resources'])).stdout, 'memo://1  A memo.');
  assert.equal((await withStandard(['modern', '--resources', 'memo://1'])).stdout, 'remember');
});

test('saves images to files', async () => {
  const { stdout } = await withStandard(['modern', 'picture', '{}', '--save', join(dir, 'out')]);
  const [, image] = JSON.parse(stdout);
  assert.equal(image.data, undefined);
  assert.match(image.path, /\.png$/);
  assert.equal(readFileSync(image.path, 'utf8'), 'fake image');
});

test('leaves binary data out unless it is saved', async () => {
  const { stdout } = await withStandard(['modern', 'picture', '{}']);
  assert.ok(!stdout.includes(PNG));
  assert.match(stdout, /10 bytes; to get them, add --save/);
});

test('describes what a tool returns', async () => {
  assert.match((await withStandard(['modern', 'query', '--full'])).stdout, /Returns: [^]*"Answer"/);
});

test('keeps credentials out of errors about the config', async () => {
  const broken = await mctap(['demo'], { TEST_TOKEN: 'top\nsecret' });
  assert.match(broken.stderr, /header Authorization is not valid/);
  assert.doesNotMatch(broken.stderr, /top|secret/);
  assert.doesNotMatch((await mctap(['http://user:hidden@127.0.0.1:1/'], {})).stderr, /hidden/);
});

test('treats a direct URL as literal text', async () => {
  const result = await mctap([base + '/mcp?key=${TEST_TOKEN}']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(decodeURIComponent(seen[0].path), '/mcp?key=${TEST_TOKEN}');
});

test('stops when pagination returns to an earlier cursor', async () => {
  const result = await mctap([`${base}/cycle`, '--stats']);
  assert.deepEqual(JSON.parse(result.stderr.split('\n').at(-1)).errors, ['server']);
  assert.match(result.stderr, /repeated cursor/);
  assert.equal(seen.filter(r => r.method === 'tools/list').length, 3);
});

test('rejects conflicting authentication settings before connecting', async () => {
  const path = join(dir, 'conflict.json');
  writeFileSync(path, JSON.stringify({ demo: { url: base, headers: { authorization: 'hidden' }, bearerTokenEnv: 'TEST_TOKEN' } }));
  const result = await mctap(['demo'], { MCTAP_CONFIG: path });
  assert.match(result.stderr, /choose only one/);
  assert.equal(seen.length, 0);
});

test('keeps direct URLs out of login and discovery hints', async () => {
  const { stderr } = await mctap([`${base}/denied?key=hidden`]);
  assert.match(stderr, /HTTP 401[^]*--login/);
  assert.doesNotMatch(stderr, /hidden|denied/);

  const search = await mctap([`${base}/mcp?key=hidden`, 'nothing']);
  assert.match(search.stderr, /no tool matches "nothing".*mctap <server-url>$/);
  assert.doesNotMatch(search.stderr, /hidden|127\.0\.0\.1/);
});

test('requires HTTPS before using credentials outside loopback', async () => {
  const path = join(dir, 'insecure.json');
  const url = 'http://remote.invalid/mcp?key=hidden';
  writeFileSync(path, JSON.stringify({
    header: { url, headers: { 'X-API-Key': 'hidden' } },
    env: { url, bearerTokenEnv: 'TEST_TOKEN' },
    file: { url, bearerTokenFile: 'missing' },
  }));
  for (const args of [['header'], ['env'], ['file'], [url, '--login']]) {
    const { code, stderr } = await mctap(args, { MCTAP_CONFIG: path, TEST_TOKEN: 'hidden' });
    assert.equal(code, 1);
    assert.match(stderr, /HTTPS/);
    assert.doesNotMatch(stderr, /hidden/);
  }
});

test('reports settings of other MCP clients that it does not support', async () => {
  for (const [name, reason] of [['sse', /"type": "sse"/], ['ws', /"type": "ws"/], ['helper', /"headersHelper"/], ['metadata', /"authServerMetadataUrl"/]]) {
    for (const args of [[name], [name, '--login']]) {
      const { code, stderr } = await withStandard(args);
      assert.equal(code, 1);
      assert.match(stderr, reason);
    }
  }
  assert.equal(seen.length, 0);
});

test('says whether the config or the arguments are wrong', async () => {
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{"Authorization": hidden}');
  const { stderr } = await mctap(['demo', 'echo', '{}'], { MCTAP_CONFIG: broken });
  assert.match(stderr, /config file .*broken\.json is not valid JSON/);
  assert.doesNotMatch(stderr, /hidden/);
  assert.match((await withStandard(['number'])).stderr, /put it in double quotes/);
});

test('keeps whole numbers exact that JavaScript would round', async () => {
  const big = '{"id":12345678901234567891,"n":[-9007199254740993,1.5]}';
  assert.equal((await mctap(['demo', 'echo', big])).stdout, big);
  const { stdout } = await script(`
    const { id } = await modern.big();
    console.log(String(id), JSON.stringify(await fallback.echo({ id })));
  `);
  assert.equal(stdout, '12345678901234567891 {"id":12345678901234567891}');
});

test('refuses arguments that are not an object', async () => {
  assert.match((await mctap(['demo', 'echo', '5'])).stderr, /must be a JSON object/);
  assert.equal(seen.length, 0);
});

test('accepts a URL without a config file, and a default for an unset variable', async () => {
  assert.match((await mctap([`${base}/mcp`], { MCTAP_CONFIG: '' })).stdout, /^echo/);
  assert.match((await withStandard(['fallback'])).stdout, /^echo/);
});

test('uses the config file in the home folder unless told otherwise', async () => {
  const at = join(dir, 'home', '.config', 'mctap', 'config.json');
  const home = { HOME: join(dir, 'home'), USERPROFILE: join(dir, 'home') }; // Windows uses the second
  const missing = await mctap([], { MCTAP_CONFIG: '', ...home });
  assert.deepEqual([missing.code, missing.stderr], [1, `mctap: no config file at ${at}; create it, or set MCTAP_CONFIG to the path of another`]);

  mkdirSync(join(at, '..'), { recursive: true });
  writeFileSync(at, '{"global":{}}');
  assert.equal((await mctap([], { MCTAP_CONFIG: '', ...home })).stdout, 'global');
  assert.equal((await mctap([], { MCTAP_CONFIG: '', XDG_CONFIG_HOME: join(dir, 'home', '.config') })).stdout, 'global');
  assert.equal((await mctap([], { ...home })).stdout, 'demo\nmoved');
});

test('gives up after the timeout', async () => {
  assert.match((await withStandard(['slow', '--timeout', '0.3'])).stderr, /timeout/);
  assert.match((await withStandard(['slow', '--timeout', 'soon'])).stderr, /must be a number/);
});

for (const mode of ['old', 'modern']) {
  test(`calls a local server (${mode}) without passing it other credentials`, async () => {
    const { stdout, stderr } = await withStandard([`local-${mode}`, 'any', '{"a":1}']);
    assert.equal(stderr, '');
    const { args, env } = JSON.parse(stdout);
    assert.deepEqual(args, { a: 1 });
    assert.equal(env.GIVEN, 'secret');
    assert.equal(env.OTHER_SECRET, undefined);
  });
}

test('runs a .cmd file on Windows, as npx is, with its arguments intact', { skip: process.platform !== 'win32' }, async () => {
  const { stdout, stderr } = await withStandard(['local-cmd', 'any', '{}']);
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout).argv, TRICKY);
});

test('answers a ping and keeps unusual line breaks from a local server', async () => {
  assert.equal((await withStandard(['local-old', 'pings', '{}'])).stdout, 'a\u2028b');
});

test('never repeats a call that may have run', async () => {
  assert.match((await withStandard(['local-modern', 'mutate', '{}'])).stderr, /its own error/);
  assert.equal(readFileSync(join(dir, 'mutations'), 'utf8'), 'x');
});

test('kills a local server that ignores the request to exit', async () => {
  assert.equal((await withStandard(['local-stubborn', 'any', '{}'])).code, 0);
  const pid = Number(readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').at(-1));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('notices at once when a local server dies during a call', async () => {
  assert.match((await withStandard(['local-old', 'crash', '{}', '--timeout', '3'])).stderr, /the server exited/);
});

test('reports why a local server failed to start', async () => {
  assert.match((await withStandard(['local-crash'])).stderr, /the server exited\nno database/);
  assert.match((await withStandard(['local-missing'])).stderr, /ENOENT/);
});

const script = source => withStandard(['--run', '-'], source);

test('runs a script that uses several servers, connecting to each once', async () => {
  const { stdout, stderr } = await script(`
    import { basename } from 'node:path';
    const { region } = await modern.query({ region: 'north' });
    const both = await Promise.all([fallback.echo({ a: 1 }), fallback.echo({ a: 2 })]);
    console.log(basename('/x/' + region), JSON.stringify(both));
  `);
  assert.equal(stderr, '');
  assert.equal(stdout, 'north [{"a":1},{"a":2}]');
  assert.equal(seen.filter(({ method }) => method === 'initialize').length, 1);
});

test('keeps a local server running for the whole script, then stops it', async () => {
  const { stdout } = await script(`
    const local = servers['local-old'];
    console.log(await local.count(), await local.count());
    console.log((await local.any({ a: 1 })).args.a);
  `);
  assert.equal(stdout, 'call 1 call 2\n1');
  const pid = Number(readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').at(-1));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('keeps stdin source out of import errors', async () => {
  const { code, stderr } = await script("import './missing.mjs'; // hidden");
  assert.equal(code, 1);
  assert.doesNotMatch(stderr, /data:text|hidden/);
});

test('runs a script file', async () => {
  writeFileSync(join(dir, 'script.mjs'), "console.log((await modern.query({ region: 'south' })).region);");
  assert.equal((await withStandard(['--run', join(dir, 'script.mjs')])).stdout, 'south');
});

test('says which line and tool of a script failed', async () => {
  assert.deepEqual(await script("const a = 1;\nawait fallback.broken();\nconsole.log('after');"),
    { code: 1, stdout: '', stderr: 'mctap: line 2: fallback.broken: it broke' });
  assert.deepEqual(await script('\nmissing.tool();'), { code: 1, stdout: '', stderr: 'mctap: line 2: missing is not defined' });
  // Not awaited, so it fails after the script has ended and has no line.
  assert.deepEqual(await script('fallback.broken();'), { code: 1, stdout: '', stderr: 'mctap: fallback.broken: it broke' });
});

test('lets a script handle a failed call', async () => {
  assert.deepEqual(await script('try { await fallback.broken(); } catch (error) { console.log(error.message); }'),
    { code: 0, stdout: 'fallback.broken: it broke', stderr: '' });
});

test('makes parallel calls to a tool that wants arguments as headers', async () => {
  const { stdout, stderr } = await script(`
    const all = await Promise.all(['a', 'late'].map(region => modern.query({ region })));
    console.log(all.map(({ region }) => region).join());
  `);
  assert.deepEqual([stdout, stderr], ['a,late', '']);
});

test('lets a script try again after a failed connection', async () => {
  const { stdout } = await script(`
    try { await flaky.echo(); } catch { console.log('failed'); }
    console.log((await flaky.echo({ a: 1 })).a);
  `);
  assert.equal(stdout, 'failed\n1');
});

test('gives a script false as false', async () => {
  assert.equal((await script("console.log(await servers['local-old'].permitted() === false);")).stdout, 'true');
});

test('finishes a main() that the script does not wait for', async () => {
  const { stdout, stderr } = await script(`
    const local = servers['local-old'];
    async function main() { for (let i = 0; i < 3; i++) console.log(await local.count()); }
    main();
  `);
  assert.deepEqual([stdout, stderr], ['call 1\ncall 2\ncall 3', '']);
});

test('does not call a tool when JavaScript inspects a server', async () => {
  await script('JSON.stringify(fallback); try { String(fallback); } catch {}');
  assert.equal(seen.length, 0);
});

test('named, file and stdin scripts share JSON arguments and keep config secrets out of reports', async () => {
  const home = join(dir, 'metrics');
  const env = { XDG_STATE_HOME: home, MCTAP_CONFIG: join(dir, 'scripts.json'), MCTAP_STATS: '1' };
  const path = join(dir, 'private.mjs');
  const code = `await mctap.each([mctap.args], async args => {
    console.log(JSON.stringify(mctap.pick(await demo.echo(args), 'privateId')));
  });`;
  writeFileSync(path, code);
  writeFileSync(env.MCTAP_CONFIG, JSON.stringify({
    mcpServers: { demo: { url: base }, stats: { url: base } },
    scripts: { lookup: { file: 'private.mjs', description: 'Read one' } },
  }));
  const off = { ...env, MCTAP_STATS: '0' };
  assert.equal((await mctap(['--scripts'], off)).stdout, 'lookup  Read one');
  assert.equal((await mctap(['--', 'stats'], off)).stdout, 'echo\nsecond');
  assert.match((await mctap(['stats', '--brief'], off)).stdout, /^echo\(/);
  assert.equal((await mctap(['demo', 'echo', '--brief', '--full'], env)).code, 1);
  assert.equal((await mctap(['demo', 'echo', '{}', '--fields', 'a,'], env)).code, 1);
  assert.equal(seen.length, 0);
  assert.match((await mctap(['stats', '--json', '--brief'], env)).stderr, /use stats with/);
  assert.equal((await mctap(['--script', 'constructor'], off)).code, 1);
  assert.equal(JSON.parse((await mctap(['--json', 'stats'], env)).stdout).invocations, 0);
  const input = '{"privateId":9007199254740993}';
  for (const args of [['--script', 'lookup'], ['--run', path], ['--run', '-']]) {
    assert.deepEqual(await mctap([...args, input], env, args[1] === '-' ? code : ''), { code: 0, stdout: input, stderr: '' });
  }
  assert.equal((await mctap(['demo', 'broken', '{}'], env)).code, 1);
  const folder = join(home, 'mctap', 'stats');
  const [file] = readdirSync(folder);
  const records = readFileSync(join(folder, file), 'utf8');
  assert.doesNotMatch(records, /private|lookup|9007199254740993|demo|echo|broken|http|it broke/);
  writeFileSync(join(folder, '2000-01-01.jsonl'), records);
  writeFileSync(join(folder, file), records + 'incomplete');
  await mctap(['demo', 'echo'], env);
  assert.deepEqual(readdirSync(folder), [file]);
  const report = JSON.parse((await mctap(['stats', '--today', '--json'], env)).stdout);
  assert.deepEqual([report.invocations, report.calls, report.successes, report.failures, report.failedInvocations, report.skipped], [5, 4, 3, 1, 1, 1]);
  assert.equal(report.scriptBytes, 3 * Buffer.byteLength(code));
  assert.deepEqual([report.features.each, report.features.pick, report.features.brief], [3, 3, 1]);
  assert.deepEqual(Object.keys(report.modes).sort(), ['direct', 'discovery', 'file', 'inline', 'named']);
  assert.match((await mctap(['stats', '--days', '7'], env)).stdout, /5 invocations/);
  assert.equal((await mctap(['stats', '--days', '0'], env)).code, 1);
  assert.equal((await mctap(['stats', '--today', '--days', '7'], env)).code, 1);
});

test('statistics storage failures do not change the result of a call', async () => {
  const args = ['--run', join(dir, 'missing.mjs')];
  assert.deepEqual(await mctap(args, { MCTAP_STATS: '1', XDG_STATE_HOME: config }), await mctap(args, { MCTAP_STATS: '0' }));
  const result = await mctap(['demo', 'echo', '{}'], { TEST_TOKEN: 'secret', XDG_STATE_HOME: config, MCTAP_STATS: '1' });
  assert.deepEqual(result, { code: 0, stdout: '{}', stderr: '' });
  assert.equal(seen.filter(r => r.method === 'tools/call').length, 1);
});

test('limits whole stdout writes after selection without stopping calls', async () => {
  const env = { TEST_TOKEN: 'secret', MCTAP_MAX_BYTES: '1' };
  const args = ['demo', 'echo', '{"id":"é","extra":42}', '--fields', 'id'];
  const size = Buffer.byteLength('{"id":"é"}\n');
  assert.deepEqual(await mctap([...args, '--max-bytes', String(size)], env), { code: 0, stdout: '{"id":"é"}', stderr: '' });
  const limited = await mctap(args, env);
  assert.equal(limited.stdout, '');
  assert.equal(limited.code, 0);
  assert.match(limited.stderr, /stdout limit/);
  assert.equal(seen.filter(x => x.method === 'tools/call').length, 1);
  const script = await mctap(['--run', '-', '--max-bytes', '4', '--stats'], env, `
    console.log("é");
    console.log("é");
    await new Promise(resolve => process.stdout.write("x", resolve));
    process.stdout.setDefaultEncoding('utf16le');
    await new Promise(resolve => process.stdout.end('ab', resolve));
    await demo.echo({});
  `);
  assert.equal(script.stdout, 'é');
  const [warning, summary] = script.stderr.split('\n');
  assert.match(warning, /stdout limit/);
  const row = JSON.parse(summary);
  assert.deepEqual([row.stdoutBytes, row.omittedBytes, row.successes], [3, 8, 1]);
  assert.equal((await mctap([...args, '--max-bytes', '-1'], env)).code, 1);
  assert.equal(seen.length, 0);
});

test('summarizes error categories without storing messages and reads older records', async () => {
  const home = join(dir, 'errors');
  const env = { XDG_STATE_HOME: home, MCTAP_STATS: '1', TEST_TOKEN: 'secret' };
  const run = script => mctap(['--run', '-'], env, script);
  assert.equal((await run('throw Error("private JS")')).code, 1);
  assert.equal((await run('try { await demo.broken({}) } catch {}')).code, 0);
  assert.equal((await run('try { await mctap.each([{}], item => demo.invalidParams(item)) } catch (cause) { throw Error("wrapped", {cause}) }')).code, 1);
  for (const [args, category] of [[[`${base}/bad-init`, 'echo', '{}'], 'server'], [[base, '--resources', 'invalid'], 'arguments']]) {
    const result = await mctap([...args, '--stats']);
    assert.deepEqual(JSON.parse(result.stderr.split('\n').at(-1)).errors, [category]);
  }
  assert.equal((await mctap(['demo', 'echo', 'bad-json'], env)).code, 1);
  assert.equal((await mctap(['demo', 'broken', '{}'], env)).code, 1);
  assert.equal((await mctap(['demo', 'echo', '{}', '--max-bytes', '1'], env)).code, 0);
  const folder = join(home, 'mctap', 'stats');
  const file = join(folder, readdirSync(folder)[0]);
  const records = readFileSync(file, 'utf8');
  assert.doesNotMatch(records, /private|it broke|bad-json|invalidParams/);
  const { errors, omittedBytes, ...legacy } = JSON.parse(records.split('\n')[0]);
  writeFileSync(file, records + JSON.stringify(legacy) + '\n');
  const report = JSON.parse((await mctap(['stats', '--json'], env)).stdout);
  assert.deepEqual(report.errors, { javascript: 1, arguments: 2, server: 2, other: 0 });
  assert.equal(report.modes.inline.errors.server, 1);
  assert.deepEqual([report.invocations, report.failedInvocations, report.omittedBytes, report.skipped], [7, 5, 3, 0]);
});

test('named examples project batch results and never replay a create', async () => {
  const env = { MCTAP_CONFIG: join(dir, 'examples.json') };
  const scripts = Object.fromEntries(['batch', 'create-and-read'].map(name =>
    [name, { file: join(import.meta.dirname, 'examples', name + '.mjs') }]));
  writeFileSync(env.MCTAP_CONFIG, JSON.stringify({ mcpServers: { demo: { url: base } }, scripts }));
  const run = (name, args) => mctap(['--script', name, JSON.stringify({ server: 'demo', ...args })], env);
  const batch = await run('batch', { tool: 'echo', inputs: [{ id: 1 }, { id: 2, body: 'skip' }], start: 1 });
  assert.equal(batch.stdout, '{"id":2}');
  const stopped = await run('batch', { tool: 'broken', inputs: [{}, {}] });
  assert.match(stopped.stderr, /index 0/);
  const calls = () => seen.filter(x => x.method === 'tools/call').map(x => x.tool);
  assert.deepEqual(calls(), ['broken']);
  const projected = await run('batch', { tool: 'plain', inputs: [{}, {}] });
  assert.match(projected.stderr, /Call succeeded.*"start":1/);
  assert.deepEqual(calls(), ['plain']);
  const args = { create: 'echo', read: 'lookup', input: { id: 42 } };
  assert.equal((await run('create-and-read', args)).code, 0);
  assert.deepEqual(calls(), ['echo', 'lookup']);
  env.MCTAP_MAX_BYTES = '1';
  assert.match((await run('create-and-read', { ...args, read: 'broken' })).stderr, /Retry only the read.*"id":42/);
  assert.deepEqual(calls(), ['echo', 'broken']);
  assert.match((await run('create-and-read', { ...args, input: {} })).stderr, /no ID/);
  assert.deepEqual(calls(), ['echo']);
});
