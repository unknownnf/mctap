import { appendFileSync, closeSync, fstatSync, openSync, readSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const statsDirectory = () => join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'mctap', 'stats');
const retention = 30;
const counters = ['calls', 'successes', 'failures', 'requests', 'authRetries', 'rateRetries', 'replyBytes', 'stdoutBytes', 'scriptBytes'];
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

export function measure(options, call) {
  const start = performance.now();
  const persist = process.env.MCTAP_STATS === '1';
  const print = options.stats;
  const stats = { ...zeros(counters), mode: mode(options, call), features: features.filter(k => Boolean(options[k])) };
  const write = process.stdout.write;
  process.stdout.write = function (chunk, ...args) {
    stats.stdoutBytes += Buffer.byteLength(chunk, typeof args[0] === 'string' ? args[0] : undefined);
    return write.call(this, chunk, ...args);
  };
  process.once('exit', code => {
    const row = { ...stats, timestamp: new Date().toISOString(), code, durationMs: Math.round(performance.now() - start) };
    if (print) console.error(JSON.stringify(row));
    if (persist) {
      try { append(row); } catch { /* A logging failure must never cause a tool call to be retried. */ }
    }
  });
  return stats;
}

function totals() {
  return { invocations: 0, failedInvocations: 0, ...zeros(counters), durationMs: 0 };
}

function add(total, row) {
  total.invocations++;
  if (row.code !== 0) total.failedInvocations++;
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
      if (!modes.includes(row?.mode) || !Array.isArray(row.features) ||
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
    `Duration: ${result.durationMs} ms`,
    ...Object.entries(result.modes).map(([name, v]) => `${name}: ${v.invocations} invocations, ${v.calls} calls`),
    ...features.filter(k => result.features[k]).map(k => `${k}: ${result.features[k]}`),
    ...(result.skipped ? [`Skipped invalid records: ${result.skipped}`] : []),
  ].join('\n');
}
