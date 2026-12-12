import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
const root = resolve('.local-postgres'), data = join(root, 'data'), settings = join(root, 'settings.json');
const bin = process.env.PG_BIN || (process.platform === 'win32' ? 'C:/Program Files/PostgreSQL/16/bin' : '');
const executable = name => bin ? join(bin, name + (process.platform === 'win32' ? '.exe' : '')) : name;
function run(name, args, env = process.env, required = true) {
  const result = spawnSync(executable(name), args, { encoding: 'utf8', windowsHide: true, env, timeout: 60000, ...(name === 'pg_ctl' && args[0] === 'start' ? { stdio: 'ignore' } : {}) });
  if (required && (result.error || result.status !== 0)) throw new Error(`${name} failed: ${result.error?.message || result.stderr || result.stdout}`);
  return result;
}
mkdirSync(root, { recursive: true });
const isNew = !existsSync(settings);
const config = isNew ? { port: 55432, password: randomBytes(24).toString('hex') } : JSON.parse(readFileSync(settings, 'utf8'));
if (isNew) {
  if (existsSync(data)) throw new Error('Existing data directory without settings; refusing to overwrite.');
  const pw = join(root, 'init-password'); writeFileSync(pw, config.password, { mode: 0o600, flag: 'wx' });
  try { run('initdb', ['-D', data, '-U', 'aiops_agent', '--pwfile=' + pw, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C']); }
  finally { unlinkSync(pw); }
  writeFileSync(settings, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
}
if (run('pg_ctl', ['status', '-D', data], process.env, false).status !== 0) run('pg_ctl', ['start', '-D', data, '-l', join(root, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${config.port}`, '-w']);
const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: String(config.port), PGUSER: 'aiops_agent', PGPASSWORD: config.password, PGCONNECT_TIMEOUT: '5' };
if (run('psql', ['-w', '-d', 'postgres', '-tAc', "SELECT 1 FROM pg_database WHERE datname='aiops_agent'"], env).stdout.trim() !== '1') run('createdb', ['-w', 'aiops_agent'], env);
if (!config.appPassword) { config.appPassword = randomBytes(24).toString('hex'); writeFileSync(settings, JSON.stringify(config), { mode: 0o600 }); }
const admin = new Pool({ host: '127.0.0.1', port: config.port, user: 'aiops_agent', password: config.password, database: 'aiops_agent' });
try {
  if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname='aiops_workspace'")).rowCount) await admin.query(`CREATE ROLE aiops_workspace LOGIN PASSWORD '${config.appPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  await admin.query('GRANT CONNECT, CREATE ON DATABASE aiops_agent TO aiops_workspace');
} finally { await admin.end(); }
const url = `postgresql://aiops_workspace:${config.appPassword}@127.0.0.1:${config.port}/aiops_agent`;
if (!existsSync('.env.postgres.local')) writeFileSync('.env.postgres.local', `DATABASE_URL=${url}\nAGENT_DATABASE_SCHEMA=aiops_agent\nPORT=8180\nHOST=127.0.0.1\nMODEL_PROVIDER=mock\nNAVIGATION_DEMO=true\nAIOPS_AWS_MODE=mock\n`, { mode: 0o600, flag: 'wx' });
console.log('Local PostgreSQL ready on 127.0.0.1:' + config.port + '; connection settings saved in ignored .env.postgres.local.');
