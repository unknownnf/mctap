import { appendFileSync, closeSync, fstatSync, openSync, readSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const statsDirectory = () => join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'mctap', 'stats');
const retention = 30;
const counters = ['calls', 'successes', 'failures', 'requests', 'authRetries', 'rateRetries', 'replyBytes', 'stdoutBytes', 'scriptBytes'];
const categories = ['javascript', 'server', 'arguments', 'other'];
const features = ['brief', 'full', 'fields', 'retries', 'pick', 'each'];
const modes = ['direct', 'discovery', 'resources', 'login', 'inline', 'file', 'named'];
const zeros = keys => Object.fromEntries(keys.map(key => [key, 0]));

function day(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() - offset);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(x => String(x).padStart(2, '0')).join('-');
}

function append(row) {
  const directory = statsDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const first = day(retention - 1);
  for (const name of readdirSync(directory)) {
    if (/^\d{4}-\d\d-\d\d\.jsonl$/.test(name) && name < first) {
      try { unlinkSync(join(directory, name)); } catch { /* another process may have rotated it */ }
    }
  }
  const fd = openSync(join(directory, day() + '.jsonl'), 'a+', 0o600);
  try {
    // Separate the next record if a previous write stopped before its newline.
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    if (size) readSync(fd, last, 0, 1, size - 1);
    const prefix = size && last[0] !== 10 ? '\n' : '';
    appendFileSync(fd, prefix + JSON.stringify(row) + '\n');
  } finally {
    closeSync(fd);
  }
}

function mode(options, call) {
  if (options.script !== undefined) return 'named';
  if (options.run !== undefined) return options.run === '-' ? 'inline' : 'file';
  if (options.login || options.logout) return 'login';
  if (options.resources) return 'resources';
  return call ? 'direct' : 'discovery';
}

const origins = new WeakMap();

// Preserve the originating category through script and batch error wrappers.
export function classify(stats, error, fallback) {
  if (!stats) return error;
  let kind = fallback;
  const seen = new Set();
  for (let cause = error; cause && !seen.has(cause); cause = cause.cause) {
    if (origins.has(cause)) {
      kind = origins.get(cause);
      break;
    }
    seen.add(cause);
  }
  if (error instanceof Error) origins.set(error, kind);
  recordError(stats, kind);
  return error;
}

// Count each category at most once per invocation, even for caught exceptions.
function recordError(stats, kind) {
  if (stats && categories.includes(kind) && !stats.errors.includes(kind)) stats.errors.push(kind);
}

export function measure(options, call, limit = Infinity) {
  const start = performance.now();
  const persist = process.env.MCTAP_STATS === '1';
  const print = options.stats;
  const stats = { ...zeros(counters), omittedBytes: 0, errors: [], mode: mode(options, call), features: features.filter(k => Boolean(options[k])) };
  const { write, end, setDefaultEncoding } = process.stdout;
  let defaultEncoding = 'utf8';
  process.stdout.setDefaultEncoding = function (encoding) {
    const result = setDefaultEncoding.call(this, encoding);
    defaultEncoding = encoding;
    return result;
  };

  // Drop whole writes to avoid splitting a character or a JSON line.
  function fits(chunk, encoding) {
    const size = Buffer.byteLength(chunk, typeof encoding === 'string' && encoding ? encoding : defaultEncoding);
    if (!stats.omittedBytes && stats.stdoutBytes + size <= limit) {
      stats.stdoutBytes += size;
      return true;
    }
    if (!stats.omittedBytes) console.error(`mctap: stdout limit of ${limit} bytes exceeded. Further output suppressed. Calls continue.`);
    stats.omittedBytes += size;
    return false;
  }

  process.stdout.write = function (chunk, ...args) {
    if (fits(chunk, args[0])) return write.call(this, chunk, ...args);
    const callback = args.at(-1);
    if (typeof callback === 'function') process.nextTick(callback);
    return true;
  };
  process.stdout.end = function (chunk, ...args) {
    if (chunk == null || typeof chunk === 'function' || fits(chunk, args[0])) return end.call(this, chunk, ...args);
    const callback = args.at(-1);
    return end.call(this, typeof callback === 'function' ? callback : undefined);
  };
  process.once('exit', code => {
    if (code && !stats.errors.length) recordError(stats, 'other');
    const row = { ...stats, timestamp: new Date().toISOString(), code, durationMs: Math.round(performance.now() - start) };
    if (print) console.error(JSON.stringify(row));
    if (persist) {
      try { append(row); } catch { /* A logging failure must never cause a tool call to be retried. */ }
    }
  });
  return stats;
}

function totals() {
  return { invocations: 0, failedInvocations: 0, omittedBytes: 0, errors: zeros(categories), ...zeros(counters), durationMs: 0 };
}

function add(total, row) {
  total.invocations++;
  if (row.code !== 0) total.failedInvocations++;
  total.omittedBytes += row.omittedBytes ?? 0;
  for (const kind of categories) if (row.errors?.includes(kind)) total.errors[kind]++;
  for (const key of [...counters, 'durationMs']) total[key] += row[key];
}

export function report({ today, days, json }) {
  if (today && days !== undefined) throw new Error('choose --today or --days');
  const range = today ? 1 : Number(days ?? retention);
  if (!Number.isInteger(range) || range < 1 || range > retention) throw new Error('--days must be between 1 and 30');
  const directory = statsDirectory();
  const result = { days: range, ...totals(), modes: {}, features: zeros(features), skipped: 0 };
  for (let i = 0; i < range; i++) {
    let text;
    try { text = readFileSync(join(directory, day(i) + '.jsonl'), 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { /* skip partial records */ }
      if ((row?.omittedBytes !== undefined && (!Number.isSafeInteger(row.omittedBytes) || row.omittedBytes < 0)) ||
          (row?.errors !== undefined && !Array.isArray(row.errors)) ||
          !modes.includes(row?.mode) || !Array.isArray(row.features) ||
          ![...counters, 'durationMs', 'code'].every(k => Number.isSafeInteger(row[k]) && row[k] >= 0) || row.failures + row.successes > row.calls) {
        result.skipped++;
        continue;
      }
      add(result, row);
      add(result.modes[row.mode] ??= totals(), row);
      for (const key of features) if (row.features.includes(key)) result.features[key]++;
    }
  }
  if (json) return JSON.stringify(result);
  return [
    `Last ${range} local ${range === 1 ? 'day' : 'days'}: ${result.invocations} invocations, ${result.failedInvocations} failed`,
    `Tool calls: ${result.calls}, ${result.successes} succeeded, ${result.failures} failed`,
    `Requests: ${result.requests}, auth retries: ${result.authRetries}, rate retries: ${result.rateRetries}`,
    `Bytes: ${result.replyBytes} replies, ${result.stdoutBytes} stdout, ${result.scriptBytes} scripts`,
    `Output omitted: ${result.omittedBytes} bytes`,
    `Invocations with errors: ${categories.map(k => k + ' ' + result.errors[k]).join(', ')}`,
    `Duration: ${result.durationMs} ms`,
    ...Object.entries(result.modes).map(([name, v]) => `${name}: ${v.invocations} invocations, ${v.calls} calls`),
    ...features.filter(k => result.features[k]).map(k => `${k}: ${result.features[k]}`),
    ...(result.skipped ? [`Skipped invalid records: ${result.skipped}`] : []),
  ].join('\n');
}
