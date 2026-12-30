// Connects to MCP servers: over HTTP or by running them, with the current protocol or the older handshake.
import { classify } from './stats.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { accessToken, challengeParam, login, loginFor, logout, needScope, secure } from './login.mjs';

export const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const CLIENT = { name: 'mctap', version };
const MODERN = '2026-07-28'; // the first protocol version without a handshake
const LEGACY = '2025-11-25'; // the last one with it
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const META = {
  [VERSION_KEY]: MODERN,
  'io.modelcontextprotocol/clientInfo': CLIENT,
  'io.modelcontextprotocol/clientCapabilities': {},
};
const HEADER_MISMATCH = -32020;
// Local servers get only these variables, plus their own `env`: the shell also holds other servers' credentials.
const INHERITED = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'TMPDIR',
  // Windows. Node itself adds SYSTEMROOT, USERPROFILE and a few others that every program there needs.
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PATHEXT', 'COMSPEC', 'TEMP', 'TMP',
];
const WINDOWS = process.platform === 'win32';

// Lets JSON.stringify write the BigInts that parseJson makes, also in a user's script.
BigInt.prototype.toJSON = function () { return JSON.rawJSON(String(this)); };

/** JSON.parse, but a whole number too large for JavaScript becomes a BigInt: rounded, an id would name another record. */
export const parseJson = text => JSON.parse(text, (_, value, { source }) =>
  typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(source) ? BigInt(source) : value);

/** Replaces ${NAME} and ${NAME:-default} with the environment variable, so config files never hold secrets. */
function expand(text) {
  if (typeof text !== 'string') throw new Error('the config has a number or other value where it needs text; put it in double quotes');
  return text.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, name, fallback) => {
    const value = process.env[name] || fallback;
    if (value === undefined) throw new Error(`${name} is not set`);
    return value;
  });
}

const expandAll = object => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, expand(value)]));

/** The reply to request `id` in a response, which a server may send as plain JSON or as an event stream. */
async function readReply(response, id) {
  // An error can lack the id when the server could not read the request.
  const find = data => {
    let message;
    try { message = parseJson(data); } catch { return undefined; }
    if (message?.method !== undefined) return undefined; // a request of the server's own, which may use the same id
    return message?.id === id || (message?.error && (message.id ?? null) === null) ? message : undefined;
  };
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return find(await response.text());

  let rest = '';
  let data = [];
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = chunk.split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop();
    for (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5));
      if (line.trim()) continue;
      const reply = find(data.join('\n')); // an empty line ends an event
      if (reply) return reply; // the server may keep the stream open after it
      data = [];
    }
  }
  if (rest.startsWith('data:')) data.push(rest.slice(5));
  return find(data.join('\n'));
}

/** The error in a failed HTTP response: the server's own JSON-RPC error if it sent one, otherwise the status and body. */
function httpError(status, body) {
  try {
    const { error } = JSON.parse(body);
    if (error.message) return { error };
  } catch { /* not JSON-RPC */ }
  return { error: { message: `HTTP ${status} ${body.trim().slice(0, 300)}`.trim() } };
}

/** Header values must be plain ASCII; the protocol wraps anything else in base64. */
function headerValue(value) {
  const text = String(value);
  const plain = /^$|^[\x21-\x7e]([\t\x20-\x7e]*[\x21-\x7e])?$/.test(text) && !/^=\?base64\?.*\?=$/.test(text);
  return plain ? text : `=?base64?${Buffer.from(text).toString('base64')}?=`;
}

/** The arguments a tool wants repeated as headers, marked with `x-mcp-header` in its schema. */
const paramHeaders = (schema, input) => Object.entries(schema?.properties ?? {}).flatMap(([key, property]) => {
  const value = input?.[key];
  if (value === undefined || value === null) return [];
  const name = property['x-mcp-header'];
  return [...(name ? [[`Mcp-Param-${name}`, headerValue(value)]] : []), ...paramHeaders(property, value)];
});

/** The address and fixed headers of a server, and its login unless the config already has credentials. */
function endpoint(server, { type, headersHelper, url, headers: extra = {}, bearerTokenEnv, bearerTokenFile, oauth: { clientId, clientSecret, callbackPort, scopes, authServerMetadataUrl } = {} }) {
  // Other MCP clients allow these in the same file. Ignoring them would only fail later, with a confusing error.
  if (['sse', 'ws'].includes(type)) throw new Error(`mctap does not support "type": "${type}"; use the server's "http" address if it has one`);
  if (headersHelper) throw new Error('mctap does not support "headersHelper"; use "headers" with a variable, or --login');
  const address = server === url ? url : expand(url);
  // Checked here because fetch and Headers repeat the whole value, with any secret in it, in their errors.
  if (!URL.canParse(address)) throw new Error('the "url" is not a valid address');
  if (new URL(address).username || new URL(address).password) throw new Error('put credentials in "headers", not in the "url"');
  const base = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
  // Custom headers may contain API keys under arbitrary names.
  if (bearerTokenEnv || bearerTokenFile !== undefined || Object.keys(extra).length) secure(address);
  const authHeaders = Object.keys(extra).filter(key => key.toLowerCase() === 'authorization');
  if (authHeaders.length + Number(bearerTokenEnv !== undefined) + Number(bearerTokenFile !== undefined) > 1) {
    throw new Error('choose only one of Authorization, bearerTokenEnv or bearerTokenFile');
  }
  const configured = expandAll(extra);
  if (bearerTokenEnv) configured.Authorization = `Bearer ${expand(`\${${bearerTokenEnv}}`)}`;
  for (const [name, value] of Object.entries(configured)) {
    try { base.set(name, value); } catch { throw new Error(`the value of the header ${name} is not valid; check for line breaks`); }
  }
  if (bearerTokenFile !== undefined) {
    const file = resolve(dirname(process.env.MCTAP_CONFIG), expand(bearerTokenFile));
    const readToken = () => {
      const token = readFileSync(file, 'utf8').trim();
      if (!/^[!-~]+$/.test(token)) throw new Error('bearerTokenFile must contain one nonempty token');
      return token;
    };
    return { address, base, readToken };
  }
  if (base.has('Authorization')) return { address, base };
  if (authServerMetadataUrl) throw new Error('mctap does not support "authServerMetadataUrl"; it finds the login server through the MCP server');
  const oauth = { clientId: clientId && expand(clientId), clientSecret: clientSecret && expand(clientSecret), callbackPort, scopes };
  return { address, base, account: loginFor(server, address, oauth) };
}

// One budget per exchange, shared by transport and tool-level rate limits.
function rateLimit(timeout, { retries = 0, stats }) {
  let waits = 0;
  return async (after = null) => {
    if (waits >= retries) return false;
    const delay = after === null ? 1000 * 2 ** waits
      : /^\d+$/.test(after) ? Number(after) * 1000 : Math.max(0, Date.parse(after) - Date.now());
    if (!Number.isFinite(delay) || delay > timeout) return false;
    await sleep(delay);
    waits++;
    if (stats) stats.rateRetries++;
    return true;
  };
}

function http(server, config, timeout, options) {
  const { stats } = options;
  const { address, base, account, readToken } = endpoint(server, config);
  let session; // the headers last sent in an older server's session, for the credentials to end it with

  async function send(message, { headers: own = [], retry = rateLimit(timeout, options) } = {}) {
    const { method, params } = message;
    const headers = new Headers(base);
    if (params?._meta) {
      headers.set('MCP-Protocol-Version', params._meta[VERSION_KEY]);
      headers.set('Mcp-Method', method);
      const name = params.name ?? params.uri;
      if (name) headers.set('Mcp-Name', headerValue(name));
    }
    for (const [name, value] of own) headers.set(name, value);

    const credential = rejected => readToken ? readToken() : account && accessToken(account, rejected);
    let token = await credential();
    let response;
    let renewed = false;
    while (true) {
      if (token) {
        secure(address);
        headers.set('Authorization', `Bearer ${token}`);
      } else if (account) headers.delete('Authorization');
      response = await fetch(address, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        redirect: 'error', // a redirect could carry the credentials to another host
        signal: AbortSignal.timeout(timeout),
      });
      if (response.status === 401 && token && !renewed) {
        await response.body?.cancel();
        const next = await credential(token);
        if (!next || next === token) break;
        token = next;
        renewed = true;
        if (stats) stats.authRetries++;
        continue;
      }
      if (response.status !== 429) break;
      const after = response.headers.get('retry-after');
      await response.body?.cancel();
      if (!await retry(after)) throw new Error('HTTP 429 rate limited' + (after ? `; Retry-After: ${after}` : ''));
      token = await credential();
    }
    if (response.status === 401) {
      const hint = account ? `To log in, run: ${account.loginCommand}`
        : readToken ? 'Check the token in bearerTokenFile.'
          : config.bearerTokenEnv ? 'Refresh bearerTokenEnv and restart the command.' : 'Check the configured Authorization header.';
      const message = token || !account ? 'HTTP 401' : httpError(401, await response.text()).error.message;
      if (!response.bodyUsed) await response.body?.cancel();
      throw new Error(message + '\n' + hint);
    }
    const challenge = response.headers.get('www-authenticate');
    if (response.status === 403 && account && token && challengeParam(challenge, 'error') === 'insufficient_scope') {
      const scope = challengeParam(challenge, 'scope');
      if (scope) await needScope(account, scope);
      throw new Error(`the login lacks a permission${scope ? `: ${scope}` : ''}\n${account.oauth.scopes
        ? 'Add it to "scopes" in the config, then run' : 'To grant it, run'}: ${account.loginCommand}`);
    }
    if (!response.ok) return httpError(response.status, await response.text());
    if (message.id === undefined) {
      await response.body?.cancel();
      return {};
    }
    const reply = await readReply(response, message.id);
    if (method === 'initialize' && reply?.result) {
      base.set('MCP-Protocol-Version', reply.result.protocolVersion);
      const id = response.headers.get('mcp-session-id');
      if (id) base.set('Mcp-Session-Id', id);
    }
    if (base.has('Mcp-Session-Id')) session = headers;
    return reply;
  }

  /** Older servers keep a session until told to drop it. */
  async function close() {
    if (!session) return;
    try {
      const headers = new Headers(base);
      if (session.has('Authorization')) headers.set('Authorization', session.get('Authorization'));
      const response = await fetch(address, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
    } catch { /* the work is done, and the server drops the session on its own in the end */ }
  }

  return { send, close };
}

const running = new Set(); // local servers to kill if mctap itself is stopped early
process.on('exit', () => { for (const child of running) kill(child, 'SIGKILL'); });

function kill(child, signal) {
  if (WINDOWS) {
    // Only while it runs, because Windows soon gives the id of an ended process to another one.
    if (child.pid && child.exitCode === null) {
      spawnSync(join(process.env.WINDIR, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    }
    return;
  }
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

/**
 * The file, arguments and extra options to spawn a command with. On Windows, npx and similar are .cmd files.
 * Only cmd.exe runs those, and it reads its command line as code, so every special character is escaped:
 * once for cmd.exe, and once more for the .cmd file, which passes its arguments on through another such line.
 */
function launch(command, args, { cwd, env }) {
  if (!WINDOWS) return [command, args];
  const names = /\.(com|exe|bat|cmd)$/i.test(command) ? [command] : ['.com', '.exe', '.bat', '.cmd'].map(extension => command + extension);
  const folders = /[\\/]/.test(command) ? ['.'] : (env.PATH ?? '').split(';').filter(Boolean);
  const file = folders.flatMap(folder => names.map(name => resolve(cwd, folder, name))).find(path => existsSync(path));
  if (!/\.(bat|cmd)$/i.test(file)) return [command, args];

  if (args.some(arg => /[\r\n]/.test(arg))) throw new Error(`Windows cannot pass an argument with a line break to ${file}`);
  const escape = text => text.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&');
  const quote = arg => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  const line = [escape(file), ...args.map(arg => escape(escape(quote(arg))))].join(' ');
  return [env.COMSPEC ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }];
}

/** Runs a local server and exchanges one JSON message per line with it. */
function stdio({ command, args = [], env = {}, cwd = '.' }, timeout) {
  const spawnOptions = {
    cwd: resolve(dirname(process.env.MCTAP_CONFIG), expand(cwd)),
    env: { ...Object.fromEntries(INHERITED.filter(name => process.env[name]).map(name => [name, process.env[name]])), ...expandAll(env) },
    detached: !WINDOWS, // its own process group, so kill() also reaches what npx and similar launchers start
    windowsHide: true,
  };
  const [file, parameters, extraOptions] = launch(expand(command), args.map(expand), spawnOptions);
  const waiting = new Map(); // by request id, the functions that settle it
  let child;
  let log = '';

  function start() {
    log = '';
    child = spawn(file, parameters, { ...spawnOptions, ...extraOptions });
    const started = child;
    running.add(started);
    child.stdin.on('error', () => {}); // the close event reports a dead server
    child.stderr.setEncoding('utf8').on('data', data => { log = (log + data).slice(-2000); });
    let rest = '';
    child.stdout.setEncoding('utf8').on('data', data => {
      const lines = data.split('\n'); // not readline: it also splits at U+2028, which JSON allows inside text
      lines[0] = rest + lines[0];
      rest = lines.pop();
      lines.forEach(receive);
    });
    child.on('error', error => { log = error.message; }); // it could not start; close follows
    child.on('exit', () => {
      kill(started, 'SIGTERM'); // helpers it left behind, which would also delay the close event
      // Windows cannot find those helpers any more, so stop listening to them once the last output is in.
      if (WINDOWS) setTimeout(() => { started.stdout.destroy(); started.stderr.destroy(); }, 200).unref();
    });
    child.on('close', () => {
      running.delete(started);
      child = undefined;
      for (const { reject } of waiting.values()) reject(exited());
    });
  }

  function receive(line) {
    let message;
    try { message = parseJson(line); } catch { return; } // some servers print plain text here
    if (message?.method === undefined) return waiting.get(message?.id)?.resolve(message);
    if (message.id === undefined) return;
    // Older servers may send requests of their own, and wait for the reply to a ping.
    const reply = message.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not found' } };
    child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply })}\n`);
  }

  const exited = () => new Error(`the server exited\n${log}`.trim());

  async function send(message) {
    if (!child && message.method !== 'initialize') throw exited(); // a restart would silently lose its state
    if (!child) start();
    child.stdin.write(`${JSON.stringify(message)}\n`);
    if (message.id === undefined) return {};
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        waiting.set(message.id, { resolve, reject });
        timer = setTimeout(() => reject(new Error(`no response after ${timeout / 1000}s\n${log}`.trim())), timeout);
      });
    } finally {
      clearTimeout(timer);
      waiting.delete(message.id);
    }
  }

  /** Closing stdin asks the server to exit; one that does not is killed. */
  async function close() {
    if (!child) return;
    const stopping = child;
    const closed = new Promise(done => stopping.once('close', () => done(true)));
    stopping.stdin.end();
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      if (await Promise.race([closed, sleep(2000, false, { ref: false })])) return;
      kill(stopping, signal);
    }
  }

  return { send, close };
}

/** Whether the server's `allowedTools` and `blockedTools` let this tool be listed and called. */
function toolFilter({ allowedTools, blockedTools = [] }) {
  for (const list of [allowedTools ?? [], blockedTools]) {
    if (!Array.isArray(list)) throw new Error('allowedTools and blockedTools must be lists');
  }
  return name => (allowedTools?.includes(name) ?? true) && !blockedTools.includes(name);
}

/** A part of a result with only the size of its binary data, which would flood an agent's context. */
export function withoutData({ data, blob, resource, ...part }) {
  if (resource) return { ...part, resource: withoutData(resource) };
  const encoded = data ?? blob;
  return encoded === undefined ? part : { ...part, omitted: `${Buffer.byteLength(encoded, 'base64')} bytes; to get them, add --save DIR` };
}

/** Plain text if every part of a result is text, otherwise JSON. */
export const render = parts => parts.every(part => typeof part.text === 'string')
  ? parts.map(part => part.text).join('\n')
  : JSON.stringify(parts);

/**
 * A client for one configured server. It checks the config at once, connects on first use and then stays
 * connected until close(). `timeout` is how long to wait for each response, in milliseconds.
 */
export function createClient(server, config, timeout, options = {}) {
  if (!config.url && !config.command) throw new Error('the config needs a "url" or a "command"');
  const allowed = toolFilter(config);
  const { stats } = options;
  const { send, close } = config.command ? stdio(config, timeout) : http(server, config, timeout, options);
  let modern = false;
  let connection;
  let tools; // fetched when a tool first wants arguments as headers
  let id = 0;

  async function exchange(method, params = {}, sendOptions, retry = rateLimit(timeout, options)) {
    const message = { jsonrpc: '2.0', id: ++id, method, params: modern ? { ...params, _meta: META } : params };
    if (stats) stats.requests++;
    const reply = await send(message, { ...sendOptions, retry });
    if (stats && reply) stats.replyBytes += Buffer.byteLength(JSON.stringify(reply));
    if (!reply) throw Object.assign(new Error('no response from the server'), { rpc: {} });
    // Plane reports upstream 429s inside a successful HTTP response. Only
    // match explicit failures, never text in a successful document or ticket.
    if (method === 'tools/call' && options.retries) {
      const failure = reply.error?.message ?? (reply.result?.isError && reply.result.content?.[0]?.text);
      if (typeof failure === 'string' && /^(?:Error calling tool ['"][^'"]+['"]:\s*)?HTTP 429\b/i.test(failure.trim())) {
        const after = /\bRetry-After:\s*(\d+)\b/i.exec(failure)?.[1];
        if (await retry(after)) return exchange(method, params, sendOptions, retry);
      }
    }
    if (reply.error) throw Object.assign(new Error(reply.error.message), { rpc: reply.error });
    const { resultType = 'complete' } = reply.result; // older servers leave it out
    if (resultType === 'input_required') throw new Error('the server asked for user input, which mctap does not support');
    if (resultType !== 'complete') throw new Error(`the server sent an unknown kind of result: ${resultType}`);
    return reply.result;
  }

  async function handshake() {
    modern = false;
    await exchange('initialize', { protocolVersion: LEGACY, capabilities: {}, clientInfo: CLIENT });
    const { error } = await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (error) throw new Error(error.message);
  }

  /** The protocol versions a server without a handshake supports, or undefined if it needs the handshake. */
  async function discover() {
    modern = true;
    try {
      return (await exchange('server/discover')).supportedVersions;
    } catch (error) {
      if (error.rpc) return error.rpc.data?.supported;
      throw error;
    }
  }

  async function connect() {
    if (config.command) {
      // The spec suggests server/discover first, but some older local servers exit or stay silent when they get it.
      try {
        return await handshake();
      } catch (error) {
        if (error.rpc && (await discover())?.includes(MODERN)) return;
        throw error;
      }
    }
    const versions = await discover();
    if (versions?.includes(MODERN)) return;
    if (versions?.length && versions.every(version => version > MODERN)) {
      throw new Error(`the server only supports newer protocol versions: ${versions.join(', ')}`);
    }
    await handshake();
  }

  const rpcCategory = error => error.rpc?.code === -32602 ? 'arguments' : 'server';

  async function request(...message) {
    // A failed connection is forgotten, so a script can try again.
    try {
      await (connection ??= connect().catch(error => {
        connection = undefined;
        throw classify(stats, error, 'server');
      }));
      return await exchange(...message);
    } catch (error) {
      // Tool calls may still recover from a header mismatch in call().
      if (message[0] !== 'tools/call') classify(stats, error, rpcCategory(error));
      throw error;
    }
  }

  /** Every item of a paged list; `kind` is 'tools' or 'resources'. */
  async function listAll(kind) {
    const items = [];
    const cursors = new Set();
    let cursor;
    do {
      const page = await request(`${kind}/list`, cursor ? { cursor } : {});
      items.push(...page[kind]);
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== 'string' || cursors.has(cursor))) {
        throw classify(stats, new Error(`${kind}/list returned an invalid or repeated cursor`), 'server');
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return items;
  }

  /** Calls the tool with exactly this name. A result the tool marks as an error is thrown. */
  async function call(tool, input) {
    if (!allowed(tool)) throw new Error(`the config does not allow the tool ${tool}`);
    const attempt = () => request('tools/call', { name: tool, arguments: input }, {
      headers: paramHeaders(tools?.find(({ name }) => name === tool)?.inputSchema, input),
    });
    const known = tools; // a parallel call may fetch them while this one is refused
    let result;
    try {
      result = await attempt();
    } catch (error) {
      // Only in the current protocol over HTTP does this code mean that the call was refused before it ran.
      if (!modern || config.command || known || error.rpc?.code !== HEADER_MISMATCH) throw error;
      // shortcut: few tools want arguments as headers, so schemas are only fetched after a refusal; fetch them first if a proxy needs it
      tools ??= await listAll('tools');
      result = await attempt();
    }
    const { isError, content = [] } = result;
    const structuredContent = result.structuredContent ?? undefined;
    if (isError) throw new Error(render(content.map(withoutData)) || JSON.stringify(structuredContent) || 'the tool failed without a reason');
    return { structuredContent, content };
  }

  return {
    async call(tool, input) {
      if (stats) stats.calls++;
      try {
        const result = await call(tool, input);
        if (stats) stats.successes++;
        return result;
      } catch (error) {
        if (stats) stats.failures++;
        throw classify(stats, error, rpcCategory(error));
      }
    },
    close,
    listTools: async () => (await listAll('tools')).filter(({ name }) => allowed(name)),
    listResources: () => listAll('resources'),
    readResource: async uri => (await request('resources/read', { uri })).contents,
  };
}

/** The login of a server, for the commands that change it. */
function changeableLogin(server, config) {
  if (!config.url) throw new Error('only servers with a "url" have a login');
  const found = endpoint(server, config);
  if (!found.account) throw new Error('the config already supplies credentials, so a login would not be used');
  return found;
}

export async function logIn(server, config, timeout) {
  const { address, base, account } = changeableLogin(server, config);
  secure(address);
  // The refusal of a request without credentials says where and how to log in.
  const response = await fetch(address, {
    method: 'POST',
    headers: base,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: CLIENT } }),
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  await response.body?.cancel();
  await login(account, response.headers.get('www-authenticate'));
}

/** Forgets the login. Returns whether there was one. */
export const logOut = async (server, config) => logout(changeableLogin(server, config).account);
