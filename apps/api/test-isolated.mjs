// Local integration tests only. Never write to the template or the application database.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = new URL(process.env.DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(url.hostname) || !['postgres:', 'postgresql:'].includes(url.protocol)) {
  throw new Error('Tes terisolasi memerlukan PostgreSQL lokal.');
}
const db = 'pmo_qa_' + randomUUID().replaceAll('-', '');
url.pathname = '/' + db;
url.search = '';
const storage = mkdtempSync(join(tmpdir(), 'pmo-test-'));
const env = {
  ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432',
  PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
  DATABASE_URL: url.href, STORAGE_DIR: storage, NODE_ENV: 'test',
  QWEN_API_KEY: '', QWEN_BASE_URL: 'http://127.0.0.1:1/v1',
  ALLOW_SELF_APPROVAL: 'false', DEMO_MODE: 'false',
};
const run = (bin, ...args) => execFileSync(bin, args, { env, stdio: 'inherit' });
let created = false;
try {
  const args = process.argv.slice(2);
  const fresh = args[0] === '--fresh';
  run('createdb', db);
  created = true;
  if (fresh) {
    args.shift();
    run('npm', 'run', 'db:push', '--', '--skip-generate');
  } else {
    const dump = join(storage, 'template.dump');
    run('pg_dump', '-Fc', '--no-owner', '-f', dump, 'pmo_erp_test');
    run('pg_restore', '--no-owner', '--no-acl', '--exit-on-error', '-d', db, dump);
  }
  // A template created before the two module merges lacks these columns.
  for (const migration of ['20261227170500_invoice_line_quantity_unit', '20261229010000_perjadin_nomor_surat']) {
    run('psql', '-X', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', 'prisma/migrations/' + migration + '/migration.sql');
  }
  // Verify that a second master seed leaves every row unchanged.
  const snapshot = () => {
    // COPY encodes embedded newlines. Include table names when comparing rows.
    const dump = execFileSync('pg_dump', ['--data-only', db], {
      env, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
    });
    const result = [];
    let table;
    for (const line of dump.split('\n')) {
      if (line === '\\.') table = undefined;
      else if (table) result.push(table + '\t' + line);
      else if (line.startsWith('COPY ')) table = line;
    }
    return result.sort();
  };
  const before = snapshot();
  run('npm', 'run', 'db:seed');
  const seeded = snapshot();
  if (!seeded.length) throw new Error('Master seed produced no rows');
  const rows = new Set(seeded);
  if (before.some(row => !rows.has(row))) throw new Error('Seed changed existing data');
  run('npm', 'run', 'db:seed');
  const repeated = snapshot();
  if (seeded.length !== repeated.length || seeded.some((row, i) => row !== repeated[i])) {
    throw new Error('Second seed changed data');
  }
  console.log('Seed verified', before.length, seeded.length, repeated.length);
  // Dates used by perjadin, honorarium, FIN-36 and ERP. Only the disposable clone is modified.
  run('psql', '-X', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', `
    INSERT INTO "FiscalPeriod"(id,code,name,"startDate","endDate")
    SELECT gen_random_uuid(),'FP-'||m,'QA '||m,(m||'-01')::date,
      (m||'-01')::date + interval '1 month' - interval '1 second'
    FROM unnest(ARRAY['2003-03','2003-04','2002-03','2002-04','2002-05','2026-01','2026-12']) AS m
    ON CONFLICT (code) DO UPDATE SET status='OPEN', "isClosed"=false;
    INSERT INTO "Customer"(id,code,name,"taxCollectorProfile","contactPerson",email,phone,address)
    SELECT gen_random_uuid(),'QA-UT','QA UT','INTERNAL_UT','QA','qa@example.invalid','0000','QA'
    WHERE NOT EXISTS (SELECT FROM "Customer" WHERE "taxCollectorProfile"='INTERNAL_UT');
  `);
  run('npm', 'run', 'db:seed:sbm-perjadin');
  run('npm', 'run', 'test', '-w', 'apps/api', '--', '--no-file-parallelism', ...args);
} finally {
  rmSync(storage, { recursive: true, force: true });
  if (created) run('dropdb', db);
}
