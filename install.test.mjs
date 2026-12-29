// Runs the installer and the command it creates in a real shell: on Windows, that is Git Bash.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'mctap install '));
const installer = readFileSync(join(import.meta.dirname, 'install.sh'), 'utf8');

const version = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')).version;
const downloads = [];

// Serves the files to install, and an MCP server that returns its arguments.
const fake = createServer(async (req, res) => {
  if (req.method === 'GET') {
    const [, ref, file] = req.url.split('/');
    downloads.push(ref);
    if (!['main', 'v1.2.3'].includes(ref) || !['mctap.mjs', 'client.mjs', 'login.mjs', 'stats.mjs', 'package.json'].includes(file)) {
      return res.writeHead(404).end();
    }
    return res.end(readFileSync(join(import.meta.dirname, file)));
  }
  const { id, method, params } = JSON.parse((await req.toArray()).join(''));
  const result = method === 'server/discover' ? { supportedVersions: ['2026-07-28'] } : { content: [], structuredContent: params.arguments };
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
let base;
before(async () => {
  await new Promise(done => fake.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${fake.address().port}`;
});
after(() => { fake.close(); fake.closeAllConnections(); rmSync(home, { recursive: true }); });

const shell = (script, folder = home) => new Promise(done => {
  const child = execFile('sh', ['-s'], { cwd: folder, env: { ...process.env, HOME: home, XDG_DATA_HOME: '' }, timeout: 30_000 },
    (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout: stdout.trim(), stderr: stderr.trim() }));
  child.stdin.end(script);
});
const install = (tag = '', setup = '') => {
  downloads.length = 0;
  return shell(`${setup}\nset -- ${tag}\n` + installer.replace('https://raw.githubusercontent.com/unknownnf/mctap/$ref', `${base}/$ref`));
};
const installed = script => shell(`PATH="$HOME/.local/bin:$PATH"\n${script}`);

test('installs over an older version, and a failed update changes nothing', async () => {
  await shell('mkdir -p .local/bin .local/share/mctap && echo old > .local/share/mctap/mctap.mjs && ln -s "$HOME/.local/share/mctap/mctap.mjs" .local/bin/mctap');
  const { code, stdout, stderr } = await install();
  assert.deepEqual([code, stderr], [0, '']);
  assert.deepEqual(downloads, Array(5).fill('main'));
  assert.match(stdout, /^Installed .*\/\.local\/bin\/mctap\nTo use it, add/);
  assert.match((await installed('mctap --help')).stdout, /^mctap /);

  assert.notEqual((await install('v999.0.0')).code, 0);
  assert.match((await installed('mctap --help')).stdout, /^mctap /);
  assert.equal((await shell('ls .local/share/mctap')).stdout, 'client.mjs\nlogin.mjs\nmctap.mjs\npackage.json\nstats.mjs');
});

test('pins every installed file to the requested release', async () => {
  const { code, stderr } = await install('v1.2.3', `export XDG_DATA_HOME="$HOME/data ' \\$HOME"`);
  assert.equal(code, 0, stderr);
  assert.deepEqual(downloads, Array(5).fill('v1.2.3'));
  assert.equal((await installed('mctap --version')).stdout, version);
});

test('passes arguments, paths and variables from the shell on correctly', async () => {
  await install();
  const json = '{"path":"/home/me","list":"/a:/b","spaced":"a  b","quote":"\\"","url":"memo://1"}';
  assert.deepEqual(await installed(`mctap ${base} echo '${json}'`), { code: 0, stdout: json, stderr: '' });
  assert.equal((await installed(`printf '%s' '${json}' | mctap ${base} echo -`)).stdout, json);

  writeFileSync(join(home, 'script.mjs'), 'console.log("ran");');
  writeFileSync(join(home, 'own.json'), JSON.stringify({ here: { command: 'node', args: ['-e', 'console.error(process.cwd()); process.exit(1)'], cwd: '${PWD}' } }));
  const config = 'export MCTAP_CONFIG="$PWD/own.json"';
  assert.deepEqual(await installed(`${config}\nmctap --run "$HOME/script.mjs"`), { code: 0, stdout: 'ran', stderr: '' });
  assert.match((await installed(`${config}\nmctap here`)).stderr, /the server exited\n.*mctap install /);
});
