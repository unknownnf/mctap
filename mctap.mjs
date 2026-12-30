#!/usr/bin/env node
import { existsSync, statSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { text as readAll } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { classify, measure, report } from './stats.mjs';
import { createClient, logIn, logOut, parseJson, render, version, withoutData } from './client.mjs';

const USAGE = `mctap                            list the configured servers
mctap stats [--today | --days N] [--json]  summarize local statistics
mctap --version                  print the installed version
mctap <server>                   list the names of its tools
mctap <server> TEXT              find tools by name or description, one line each
mctap <server> <tool>            show a brief signature, add --full for details
mctap <server> <tool> JSON       call it and print the result; use '{}' for no arguments, '-' to read stdin
mctap <server> --resources       list its resources
mctap <server> --resources URI   print one resource
mctap <server> --login           log in through the browser
mctap <server> --logout          forget the login
mctap --run FILE [JSON]          run JavaScript with mctap.args, '-' reads the script from stdin
mctap --scripts                  list configured scripts
mctap --script NAME [JSON]       run a configured script

In a script, each server is an object with its tools as functions:
  const { items } = await tracker.list_tasks({ limit: 5 });
  console.log(JSON.stringify(mctap.pick(items, 'id,title')));
Use servers['my-tracker'] for a name that is not a valid variable.

<server> is a name from the config file, or a URL.

--timeout SECONDS   how long to wait for each response (default 60); over HTTP, 5 minutes of silence always ends it
--save DIR          write images and other binary results to files in DIR
--brief             list short signatures for all tools on a server
--full              show full schemas for matching tools
--fields KEYS       print selected fields of a tool result, e.g. id,title
--retries N         retry HTTP 429 up to N times per request (default 0, maximum 5)
--max-bytes N       limit stdout to N bytes (default MCTAP_MAX_BYTES or unlimited)
--stats             print one JSON summary to stderr`;

const firstSentence = (description = '') => description.trim().split(/(?<=\.)\s|\n/)[0];

function signature({ name, description, inputSchema }) {
  const args = Object.entries(inputSchema.properties ?? {}).map(([key, schema]) => {
    const type = schema.type ?? (schema.enum ? 'enum' : undefined);
    return key + (inputSchema.required?.includes(key) ? '' : '?') + (type ? ':' + type : '');
  });
  return `${name}(${args.join(', ')})  ${firstSentence(description)}`.trimEnd();
}

function fields(keys) {
  if (typeof keys !== 'string') throw new Error('expected comma-separated field names');
  const names = keys.split(',').map(key => key.trim());
  if (names.includes('')) throw new Error('expected comma-separated field names');
  return names;
}

function select(value, names) {
  // Outline fetch returns one JSON metadata line followed by the document body.
  // Only projection reads the header. Scripts still receive the complete text.
  if (typeof value === 'string' && value.includes('\n')) {
    let header;
    try { header = parseJson(value.slice(0, value.indexOf('\n'))); }
    catch { /* ordinary text has no fields */ }
    if (header?.document && typeof header.document === 'object') {
      value = { ...header.document, ...header };
    }
  }
  const one = row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('field selection needs an object or a list of objects');
    return Object.fromEntries(names.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
  };
  return Array.isArray(value) ? value.map(one) : one(value);
}

// An explicit starting index keeps a resumed batch from repeating completed writes.
async function each(items, visit, start = 0) {
  if (!Array.isArray(items) || !Number.isSafeInteger(start) || start < 0 || start > items.length) throw new Error('expected an array and a valid starting index');
  for (let i = start; i < items.length; i++) {
    try { await visit(items[i], i); }
    catch (error) { throw new Error(`stopped at index ${i} of ${items.length}: ${reason(error)}`, { cause: error }); }
  }
}

const resourceSummary = ({ uri, name, description }) => `${uri}  ${firstSentence(description) || name}`;

/** Writes a part's binary data to a file and puts the path in its place. */
function save(part, index, folder) {
  if (part.resource) return { ...part, resource: save(part.resource, index, folder) };
  const { data, blob, ...rest } = part;
  const encoded = data ?? blob;
  if (encoded === undefined) return part;
  const extension = /^\w+\/(\w+)/.exec(part.mimeType)?.[1] ?? 'bin';
  const path = resolve(folder, `${Date.now()}-${process.pid}-${index + 1}.${extension}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path, Buffer.from(encoded, 'base64'), { flag: 'wx' });
  console.error(`saved ${path}`);
  return { ...rest, path };
}

/** Parses JSON from the user, and says which input was wrong. */
function readJson(text, what, stats) {
  try { return parseJson(text); } catch { throw classify(stats, new Error(`${what} not valid JSON`), 'arguments'); }
}

/** The config file's servers, either under `mcpServers` as other MCP clients write it, or directly. */
function readConfig() {
  const file = process.env.MCTAP_CONFIG;
  if (!existsSync(file)) throw new Error(`no config file at ${file}; create it, or set MCTAP_CONFIG to the path of another`);
  const config = readJson(readFileSync(file, 'utf8'), `the config file ${file} is`);
  return config;
}

function readServers() {
  const config = readConfig();
  return config.mcpServers ?? config;
}

function readScripts() {
  const config = readConfig();
  const scripts = config.mcpServers ? config.scripts ?? {} : {};
  if (typeof scripts !== 'object' || Array.isArray(scripts)) throw new Error('scripts must be an object');
  for (const [name, entry] of Object.entries(scripts)) {
    if (typeof entry?.file !== 'string' || !entry.file || typeof (entry.description ?? '') !== 'string') {
      throw new Error(`expected a script file and optional description for ${name}`);
    }
  }
  return scripts;
}

// Node's fetch has this limit of its own, and no option to change it.
const SILENT = 'the server sent nothing for 5 minutes, the longest mctap can wait over HTTP; the call may still be running';

const isAddress = server => /^https?:\/\//i.test(server);

function findServer(server) {
  if (isAddress(server)) return { url: server };
  const servers = readServers();
  if (!Object.hasOwn(servers, server)) throw new Error(`unknown server; choose from: ${Object.keys(servers).join(', ')}`);
  return servers[server];
}

/** Prefer an exact name over partial matches. */
function describe(server, tools, text, full) {
  const found = tools.find(({ name }) => name === text);
  if (!found) {
    const matches = tools.filter(({ name, description = '' }) => `${name}\n${description}`.toLowerCase().includes(text.toLowerCase()));
    if (!matches.length) {
      const target = isAddress(server) ? '<server-url>' : server === 'stats' ? '-- stats' : server;
      throw new Error(`no tool matches "${text}"; to list the names, run: mctap ${target}`);
    }
    return matches.map(full ? tool => tool.name + '\n' + definition(tool) : signature).join(full ? '\n\n' : '\n');
  }
  return full ? definition(found) : signature(found);
}

function definition(found) {
  // Not valid JSON on purpose: jq must fail here, not read the definition as if it were a result.
  return `Not called. To call it, add the arguments as JSON, or '{}' for none.

${found.description ?? ''}

Arguments: ${JSON.stringify(found.inputSchema, null, 2)}${found.outputSchema ? `

Returns: ${JSON.stringify(found.outputSchema, null, 2)}` : ''}`;
}

/** What a command on one server prints. `target` is a tool, a search text or a resource. */
async function useServer(client, server, target, args, options) {
  const show = parts => render(parts.map((part, index) => options.save ? save(part, index, options.save) : withoutData(part)));
  if (options.resources) {
    return target ? show(await client.readResource(target)) : (await client.listResources()).map(resourceSummary).join('\n');
  }
  if (args !== undefined) {
    const input = readJson(args === '-' ? await readAll(process.stdin) : args, 'the arguments are', options.stats); // before connecting, so a typo fails fast
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw classify(options.stats, new Error('the arguments must be a JSON object'), 'arguments');
    const result = await client.call(target, input); // the exact name: a search never leads to a call
    if (options.fields) return JSON.stringify(select(toValue(result), options.fields));
    const { structuredContent, content } = result;
    const text = show(content);
    return structuredContent === undefined ? text : JSON.stringify(structuredContent);
  }
  if (target && !options.full && !options.brief && options.stats) options.stats.features.push('brief');
  const tools = await client.listTools();
  return target ? describe(server, tools, target, options.full) : tools.map(options.brief ? signature : tool => tool.name).join('\n');
}

/** What a script gets from a call: the structured result if there is one, parsed JSON, plain text, or the raw parts. */
function toValue({ structuredContent, content }) {
  if (structuredContent !== undefined) return structuredContent;
  if (!content.every(part => typeof part.text === 'string')) return content;
  const text = render(content);
  try {
    const value = parseJson(text);
    return value && typeof value === 'object' ? value : text; // text such as "007" stays as the server wrote it
  } catch {
    return text;
  }
}

/** Runs a script in this process, with every configured server available by name. */
async function run(file, timeout, options, input) {
  const args = input === undefined ? {} : readJson(input, 'the script arguments are', options.stats);
  const source = file === '-' ? await readAll(process.stdin) : undefined;
  if (options.stats) {
    try { options.stats.scriptBytes = source === undefined ? statSync(file).size : Buffer.byteLength(source); }
    catch { /* Let import report file errors as usual. */ }
  }
  const url = source === undefined ? pathToFileURL(resolve(file)).href : `data:text/javascript,${encodeURIComponent(source)}`;
  const clients = Object.create(null); // made on first use, so a script only needs the credentials of the servers it calls
  const calls = [];
  let ended = false;

  const toolsOf = (name, config) => new Proxy({}, {
    // JavaScript itself looks up names such as `then`, `toJSON` and `toString`, which must not become calls.
    get: (_, tool) => typeof tool !== 'string' || ['then', 'toJSON'].includes(tool) || tool in Object.prototype ? undefined : async (input = {}) => {
      if (ended) throw new Error(`${name}.${tool}: not called, because the script had already ended; use await on everything it does`);
      const { promise, resolve: finished } = Promise.withResolvers();
      calls.push(promise);
      try {
        clients[name] ??= createClient(name, config, timeout, options);
        return toValue(await clients[name].call(tool, input));
      } catch (error) {
        throw classify(options.stats, new Error(`${name}.${tool}: ${reason(error)}`, { cause: error }), 'server');
      } finally {
        finished();
      }
    },
  });

  const servers = Object.fromEntries(Object.entries(readServers()).map(([name, config]) => [name, toolsOf(name, config)]));
  function used(feature) {
    const flags = options.stats?.features;
    if (flags && !flags.includes(feature)) flags.push(feature);
  }
  if (Object.hasOwn(servers, 'mctap')) {
    if (input !== undefined) throw new Error('rename the server called mctap to use mctap.args');
  } else {
    globalThis.mctap = {
      args,
      each(...params) { used('each'); return each(...params); },
      pick(value, keys) { used('pick'); return select(value, fields(keys)); },
    };
  }
  for (const [name, value] of Object.entries({ ...servers, servers })) {
    if (!(name in globalThis)) globalThis[name] = value; // a server called "fetch" is only in `servers`
  }

  /** Adds the script's line number, which is all an agent needs from the stack. */
  const located = error => {
    classify(options.stats, error, 'javascript');
    const [, after] = String(error?.stack).split(`${url}:`);
    const line = after && /^\d+/.exec(after)?.[0];
    const message = file === '-' ? String(reason(error)).replaceAll(url, 'stdin') : reason(error);
    return new Error(`${line ? `line ${line}: ` : ''}${message}`);
  };
  // A failed call the script did not wait for.
  process.once('unhandledRejection', error => { fail(located(error)); process.exit(1); });

  try {
    await import(url);
    // Scripts often start main() without await: go on until its calls have led to no further ones.
    while (calls.length) {
      await Promise.all(calls.splice(0));
      await new Promise(setImmediate);
    }
  } catch (error) {
    throw located(error);
  } finally {
    ended = true;
    await Promise.all(Object.values(clients).map(client => client.close()));
  }
}

/** The message of an error. For a failed fetch, only its cause says what went wrong. */
const reason = error => (/^UND_ERR_(HEADERS|BODY)_TIMEOUT$/.test(error?.cause?.code) && SILENT) || (error?.message === 'fetch failed' && (error.cause?.message || error.cause?.code)) || error?.message || String(error);

function fail(error, server) {
  const name = server && !isAddress(server) ? ` ${server}` : ''; // an address may hold a secret
  console.error(`mctap${name}: ${reason(error)}`);
  process.exitCode = 1;
}

async function main({ tokens, values: options, positionals: [server, target, args, ...extra] }) {
  if (options.help) return USAGE;
  if (options.version) return version;
  if (extra.length) throw new Error('too many arguments; put the JSON in single quotes');
  const timeout = Number(options.timeout) * 1000;
  if (!(timeout > 0 && timeout <= 86_400_000)) throw new Error('--timeout must be a number of seconds, up to 86400');
  if (!/^[0-5]$/.test(options.retries)) throw new Error('--retries must be an integer from 0 to 5');
  options.retries = Number(options.retries);
  const reportFlags = options.today || options.days !== undefined || options.json;
  const serverFlags = options.brief || options.resources || options.login || options.logout || options.full;
  const first = tokens.find(t => t.kind === 'positional' || t.kind === 'option-terminator');
  if (server === 'stats' && first?.kind === 'positional' && (reportFlags || (!serverFlags && target === undefined))) {
    if (target !== undefined || Object.keys(options).some(k => !['today', 'days', 'json', 'timeout', 'retries'].includes(k))) {
      throw new Error('use stats with --today, --days or --json');
    }
    return report(options);
  }
  if (reportFlags) throw new Error('--today, --days and --json require stats');
  function startMeasurement() {
    const raw = options['max-bytes'] ?? (process.env.MCTAP_MAX_BYTES || undefined);
    const limit = raw === undefined ? Infinity : Number(raw);
    if (raw !== undefined && (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(limit) || limit < 1)) {
      const source = options['max-bytes'] === undefined ? 'MCTAP_MAX_BYTES' : '--max-bytes';
      throw new Error(`${source} must be a positive safe integer`);
    }
    if (options.stats || process.env.MCTAP_STATS === '1' || raw !== undefined) {
      options.stats = measure(options, args !== undefined, limit);
    }
  }
  if (options.scripts) {
    if (server !== undefined || Object.keys(options).some(k => !['scripts', 'max-bytes', 'stats', 'timeout', 'retries'].includes(k))) throw new Error('use --scripts alone');
    startMeasurement();
    return Object.entries(readScripts()).map(([name, entry]) => [name, entry.description].filter(Boolean).join('  ')).join('\n');
  }
  if (options.run !== undefined || options.script !== undefined) {
    if (options.run !== undefined && options.script !== undefined) throw new Error('choose --script or --run');
    if (target !== undefined || Object.keys(options).some(k => !['script', 'run', 'max-bytes', 'timeout', 'stats', 'retries'].includes(k))) {
      throw new Error('scripts take one optional JSON argument and support --timeout, --max-bytes, --stats and --retries');
    }
    startMeasurement();
    let file = options.run;
    if (options.script !== undefined) {
      const scripts = readScripts();
      if (!Object.hasOwn(scripts, options.script)) throw new Error('unknown script. Run mctap --scripts to list names');
      file = resolve(dirname(process.env.MCTAP_CONFIG), scripts[options.script].file);
    }
    return run(file, timeout, options, server);
  }
  if (options.brief && options.full) throw new Error('choose --brief or --full');
  if ((options.brief || options.full) && (!server || args !== undefined || options.resources || options.login || options.logout)) throw new Error('--brief and --full only apply to tool discovery');
  if (options.full && !target) throw new Error('--full requires a tool name or search term');
  if (options.fields !== undefined && (args === undefined || options.resources || options.save || options.login || options.logout)) throw new Error('--fields requires a tool call without --save');
  if (options.fields !== undefined) options.fields = fields(options.fields);
  startMeasurement();
  if (!server) return Object.keys(readServers()).join('\n');

  const config = findServer(server);
  if (options.logout) return await logOut(server, config) ? 'Logged out. The login may stay valid on the server until it expires.' : 'There was no login.';
  if (options.login) {
    await logIn(server, config, timeout);
    return 'Logged in.';
  }

  const client = createClient(server, config, timeout, options);
  try {
    return await useServer(client, server, target, args, options);
  } finally {
    await client.close();
  }
}

// Exiting this way also kills local servers that are still running.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(1));

// A project sets MCTAP_CONFIG to use its own servers. Everything else shares this file.
process.env.MCTAP_CONFIG ||= join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'mctap', 'config.json');

let command;
try {
  command = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
      resources: { type: 'boolean' },
      timeout: { type: 'string', default: '60' },
      save: { type: 'string' },
      login: { type: 'boolean' },
      logout: { type: 'boolean' },
      run: { type: 'string' },
      scripts: { type: 'boolean' },
      script: { type: 'string' },
      full: { type: 'boolean' },
      brief: { type: 'boolean' },
      fields: { type: 'string' },
      retries: { type: 'string', default: '0' },
      'max-bytes': { type: 'string' },
      stats: { type: 'boolean' },
      today: { type: 'boolean' },
      days: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const output = await main(command);
  if (output !== undefined) console.log(output);
} catch (error) {
  fail(error, command && command.values.run === undefined && command.values.script === undefined ? command.positionals[0] : undefined);
}
