// Browser login (OAuth) for servers reached over HTTP, following the MCP authorization spec, 2026-07-28.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { BlockList } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const REQUEST_TIMEOUT = 15_000;
const BROWSER_TIMEOUT = 5 * 60_000;
const STALE_LOCK = 2 * REQUEST_TIMEOUT; // longer than a refresh can take

const random = () => randomBytes(32).toString('base64url');
const words = (...scopes) => [...new Set(scopes.flatMap(scope => scope?.split(' ') ?? []).filter(Boolean))].join(' ');

/**
 * Where one server's login is kept. Each config file has its own logins, so two projects can use
 * different accounts on the same server, and a changed URL never receives the old URL's token.
 */
export function loginFor(name, url, oauth = {}) {
  const config = name === url ? '' : realpathSync(process.env.MCTAP_CONFIG);
  const key = createHash('sha256').update(JSON.stringify([config, name, url])).digest('hex');
  const state = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  const loginCommand = /^https?:\/\//i.test(name) ? 'mctap <server-url> --login' : `mctap ${name} --login`;
  return { loginCommand, url, oauth, file: join(state, 'mctap', `${key}.json`) };
}

/** Changes a file. Windows briefly refuses that while another command has the file open, so there it tries again for 2 seconds. */
async function patiently(change) {
  for (let left = 100; ; left--) {
    try { return change(); } catch (error) {
      if (process.platform !== 'win32' || !left || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await sleep(20);
    }
  }
}

function validateToken(token) {
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) throw new Error('invalid OAuth access token');
}

/** The saved login, unless the config named another app, or none, when it was made. */
async function read({ file, oauth }) {
  try {
    const login = JSON.parse(await patiently(() => readFileSync(file, 'utf8')));
    if (login.clientId !== oauth.clientId) return undefined;
    validateToken(login.accessToken);
    return login;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error('invalid saved login. Run --logout and log in again.');
    throw error;
  }
}

/** Replaces the file in one step, readable only by this user, so a crash cannot leave half a login. */
async function write({ file }, login) {
  const temporary = `${file}.${process.pid}`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, JSON.stringify(login, null, 2), { mode: 0o600 });
  await patiently(() => renameSync(temporary, file));
}

const held = new Set(); // locks to release if mctap is stopped early
process.on('exit', () => { for (const lock of held) rmSync(lock, { force: true }); });

/** Runs one change to a login at a time. A refresh token often works only once, so parallel commands must not share it. */
async function locked({ file }, change) {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await patiently(() => writeFileSync(lock, '', { flag: 'wx', mode: 0o600 }));
      held.add(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    // shortcut: two waiters could both clear a lock left by a crash; use an OS lock if logins get lost
    const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (age > STALE_LOCK) await patiently(() => rmSync(lock, { force: true }));
    else await sleep(50);
  }
  try {
    return await change();
  } finally {
    await patiently(() => rmSync(lock, { force: true }));
    held.delete(lock);
  }
}

const local = new BlockList();
local.addSubnet('127.0.0.0', 8);
local.addAddress('::1', 'ipv6');

function loopback(host) {
  if (host.startsWith('[')) return local.check(host.slice(1, -1), 'ipv6');
  return host === 'localhost' || host === 'localhost.' || local.check(host);
}

/** Only local MCP servers can choose loopback endpoints for OAuth. */
export function secure(address, server = address) {
  const { protocol, hostname } = new URL(address);
  const isLocal = loopback(hostname);
  if (isLocal && !loopback(new URL(server).hostname)) {
    throw new Error('a remote server cannot use a loopback login endpoint');
  }
  if (protocol !== 'https:' && !(protocol === 'http:' && isLocal)) throw new Error('insecure address: use HTTPS for credentials and logins outside localhost');
  return address;
}

const fetchSecure = (server, address, options) =>
  fetch(secure(address, server), { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT), ...options });

/** The JSON document at an address, or undefined if there is none. */
async function getDocument(server, address) {
  const response = await fetchSecure(server, address, { headers: { Accept: 'application/json' }, redirect: 'manual' }); // a redirect counts as none
  const body = await response.text();
  if (!response.ok) return undefined;
  try { return JSON.parse(body); } catch { return undefined; } // some sites answer every path with a web page
}

async function firstDocument(server, addresses) {
  for (const address of addresses) {
    const document = await getDocument(server, address);
    if (document) return document;
  }
  return undefined;
}

/** A parameter of a WWW-Authenticate header, such as scope="read write". */
export function challengeParam(header, name) {
  for (const [, key, quoted, plain] of (header ?? '').matchAll(/([\w-]+)=(?:"([^"]*)"|([^\s,"]+))/g)) {
    if (key.toLowerCase() === name) return quoted ?? plain;
  }
  return undefined;
}

/** What the server says about itself: its official address, and who handles its logins. */
async function findResource(url, challenge) {
  const { origin, pathname } = new URL(url);
  const wellKnown = `${origin}/.well-known/oauth-protected-resource`;
  const advertised = challengeParam(challenge, 'resource_metadata');
  const metadata = await firstDocument(url, advertised ? [advertised] : [...(pathname === '/' ? [] : [wellKnown + pathname]), wellKnown]);
  // Servers older than this document handle logins at their own address.
  if (!metadata) return { resource: url.split('#')[0], issuer: origin, guessed: true };

  const resource = new URL(metadata.resource);
  const base = resource.pathname.replace(/\/$/, '');
  if (resource.origin !== origin || !`${pathname}/`.startsWith(`${base}/`)) {
    throw new Error('the login details are for another server');
  }
  const issuer = metadata.authorization_servers?.[0];
  if (!issuer) throw new Error('the server does not say where to log in');
  return { resource: metadata.resource, issuer, scopes: metadata.scopes_supported };
}

// Issuer paths and query strings can contain credentials.
const issuerOrigin = value => URL.canParse(value) ? new URL(value).origin : 'an invalid issuer';

async function findAuthorizationServer(url, { issuer, guessed }) {
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/$/, '');
  const metadata = await firstDocument(url, [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    ...(path ? [`${origin}${path}/.well-known/openid-configuration`] : []),
  ]);
  if (!metadata) throw new Error(`no login details found at ${origin}`);
  // Older servers often write their own address with a slash at the end, which a guess cannot know.
  if (metadata.issuer !== issuer && !(guessed && metadata.issuer === `${issuer}/`)) throw new Error(`the login details at ${origin} belong to ${issuerOrigin(metadata.issuer)}`);
  if (!metadata.code_challenge_methods_supported?.includes('S256')) throw new Error(`${origin} does not support secure logins (PKCE)`);
  secure(metadata.authorization_endpoint, url);
  secure(metadata.token_endpoint, url);
  return metadata;
}

/** The client to log in as: the one in the config, or a new one if the login server lets clients register themselves. */
async function getClient({ oauth, url }, metadata, redirectUri, scope) {
  const methods = metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
  if (oauth.clientId) {
    const secretMethod = methods.includes('client_secret_basic') ? 'client_secret_basic' : 'client_secret_post';
    return { id: oauth.clientId, method: oauth.clientSecret ? secretMethod : 'none' };
  }
  if (!metadata.registration_endpoint) {
    throw new Error(`${issuerOrigin(metadata.issuer)} needs a registered app; create one there and set "oauth": { "clientId": ... } in the config`);
  }
  const response = await fetchSecure(url, metadata.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'mctap',
      application_type: 'native',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: ['none', 'client_secret_basic', 'client_secret_post'].find(method => methods.includes(method)),
      scope: scope || undefined,
    }),
  });
  const reply = await response.json().catch(() => ({}));
  if (!reply.client_id) throw new Error(`could not register with ${issuerOrigin(metadata.issuer)}: ${reply.error_description ?? reply.error ?? `HTTP ${response.status}`}`);
  const method = reply.token_endpoint_auth_method ?? (reply.client_secret ? 'client_secret_basic' : 'none');
  return { id: reply.client_id, secret: reply.client_secret, method };
}

/** Asks for tokens and returns the fields of a login they fill in. */
async function requestTokens({ oauth, url }, { tokenEndpoint, resource, client }, fields) {
  const body = new URLSearchParams({ ...fields, resource });
  const headers = { Accept: 'application/json' }; // some login servers answer with a form otherwise
  const secret = client.secret ?? oauth.clientSecret; // a secret from the config is never written to disk
  if (client.method === 'client_secret_post') body.set('client_secret', secret);
  if (client.method === 'client_secret_basic') {
    headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.id)}:${encodeURIComponent(secret)}`).toString('base64')}`;
  } else {
    body.set('client_id', client.id);
  }
  const response = await fetchSecure(url, tokenEndpoint, { method: 'POST', headers, body });
  const reply = await response.json().catch(() => ({}));
  if (!response.ok || !reply.access_token) {
    throw Object.assign(new Error(`login failed: ${reply.error_description ?? reply.error ?? `HTTP ${response.status}`}`), { oauthError: reply.error });
  }
  validateToken(reply.access_token);
  if (reply.token_type && reply.token_type.toLowerCase() !== 'bearer') throw new Error(`unsupported token type: ${reply.token_type}`);
  return {
    accessToken: reply.access_token,
    ...(reply.refresh_token && { refreshToken: reply.refresh_token }),
    ...(reply.scope && { scope: reply.scope }),
    // A minute early, or sooner for a token that hardly lives longer than that.
    renewAt: reply.expires_in ? Date.now() + reply.expires_in * 1000 - Math.min(60_000, reply.expires_in * 250) : undefined,
  };
}

/** Listens on this machine for the browser to come back from the login page. */
async function listenForCallback(port = 0) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let accept = () => false;
  const listener = createServer((request, response) => {
    const { pathname, searchParams } = new URL(`http://localhost${request.url}`); // joined, because '//' alone is not a valid address
    // Any web page can send requests here, so one without our state is ignored and the wait goes on.
    const isOurs = pathname === '/callback' && accept(searchParams);
    response.writeHead(isOurs ? 200 : 400, { 'Content-Type': 'text/plain', Connection: 'close' });
    response.end(isOurs ? 'mctap received the reply. You can close this tab.' : 'Unexpected request.');
    if (isOurs) resolve(searchParams);
  });
  await new Promise((done, failed) => listener.once('error', failed).listen(port, '127.0.0.1', done));
  const timer = setTimeout(() => reject(new Error('nobody finished the login in the browser')), BROWSER_TIMEOUT);
  return {
    // A registered app has a fixed address, usually with localhost. Otherwise use exactly the address listened on.
    redirectUri: `http://${port ? 'localhost' : '127.0.0.1'}:${listener.address().port}/callback`,
    wait(state) {
      accept = params => params.get('state') === state;
      return promise;
    },
    close() {
      clearTimeout(timer);
      listener.close();
      listener.closeAllConnections();
    },
  };
}

function openBrowser(address) {
  console.error(`Opening the browser to log in. If it does not open, visit:\n${address}`);
  const [command, ...args] = {
    darwin: ['open'],
    win32: [join(process.env.WINDIR ?? '', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler'],
  }[process.platform] ?? ['xdg-open'];
  const browser = spawn(command, [...args, address], { stdio: 'ignore', detached: true });
  browser.on('error', () => {}); // the address is printed above
  browser.unref();
}

/** Logs in through the browser and saves the result. `challenge` is the server's WWW-Authenticate header, if it sent one. */
export async function login(account, challenge) {
  const { url, oauth } = account;
  secure(url);
  const found = await findResource(url, challenge);
  const { resource, scopes } = found;
  const metadata = await findAuthorizationServer(url, found);
  const { issuer } = metadata;
  const previous = await read(account);
  if (oauth.clientId && previous && previous.issuer !== issuer) {
    throw new Error(`the login issuer changed. Check the server configuration before running --logout`);
  }

  // offline_access is what some login servers want before they give out a refresh token.
  const offline = metadata.scopes_supported?.includes('offline_access') ? 'offline_access' : '';
  const wanted = words(challengeParam(challenge, 'scope') ?? scopes?.join(' '), previous?.scope, previous?.neededScope);
  const scope = oauth.scopes ?? (wanted && words(wanted, offline)); // without any, the login server picks its default

  const callback = await listenForCallback(oauth.callbackPort);
  try {
    const { redirectUri } = callback;
    const client = await getClient(account, metadata, redirectUri, scope);
    const state = random();
    const verifier = random();
    const address = new URL(metadata.authorization_endpoint);
    for (const [name, value] of Object.entries({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      resource,
      ...(scope && { scope }),
    })) address.searchParams.set(name, value);

    const reply = callback.wait(state);
    openBrowser(address.href);
    const params = await reply;

    // Checked before anything else in the reply is used, so another login server cannot stand in for this one.
    const from = params.get('iss');
    if (from === null ? metadata.authorization_response_iss_parameter_supported : from !== issuer) {
      throw new Error('the login reply did not come from the expected login server');
    }
    if (!params.get('code')) throw new Error(`login failed: ${params.get('error_description') ?? params.get('error') ?? 'no code in the reply'}`);

    const saved = { clientId: oauth.clientId, issuer, resource, tokenEndpoint: metadata.token_endpoint, client, scope };
    const tokens = await requestTokens(account, saved, {
      grant_type: 'authorization_code', code: params.get('code'), redirect_uri: redirectUri, code_verifier: verifier,
    });
    await locked(account, () => write(account, { ...saved, ...tokens }));
  } finally {
    callback.close();
  }
}

/** Forgets a login. Returns whether there was one. */
export const logout = account => locked(account, async () => {
  const existed = existsSync(account.file);
  await patiently(() => rmSync(account.file, { force: true }));
  return existed;
});

/** The saved access token, renewed if it is about to expire or is the one the server just `rejected`. */
export async function accessToken(account, rejected) {
  const usable = login => login.accessToken !== rejected && !(login.renewAt < Date.now());
  const saved = await read(account);
  if (!saved || usable(saved)) return saved?.accessToken;

  return locked(account, async () => {
    const latest = await read(account); // another command may have renewed it while this one waited
    if (!latest || usable(latest)) return latest?.accessToken;
    const expired = () => new Error(`the login has expired; run: ${account.loginCommand}`);
    if (!latest.refreshToken) {
      if (rejected) throw expired();
      return latest.accessToken;
    }
    try {
      const tokens = await requestTokens(account, latest, { grant_type: 'refresh_token', refresh_token: latest.refreshToken });
      await write(account, { ...latest, ...tokens });
      return tokens.accessToken;
    } catch (error) {
      throw ['invalid_grant', 'invalid_client'].includes(error.oauthError) ? expired() : error;
    }
  });
}

/** Remembers a permission the server asked for, so the next login requests it on top of the current ones. */
export const needScope = (account, scope) => locked(account, async () => {
  const saved = await read(account);
  if (saved) await write(account, { ...saved, neededScope: words(saved.neededScope, scope) });
});
