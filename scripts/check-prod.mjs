import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const backendDirectory = path.join(root, 'backend');
const wranglerCli = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const manifest = JSON.parse(
  readFileSync(path.join(backendDirectory, 'schema-manifest.json'), 'utf8'),
);
const database = 'mboa-messenger-db';
const worker = 'mboa-messenger-api';
const productionApiUrl = 'https://api.mboamessenger.com';
const failures = [];

function report(ok, label, detail = '') {
  const status = ok ? 'OK' : 'À CORRIGER';
  console.log(`${status} — ${label}${detail ? ` : ${detail}` : ''}`);
  if (!ok) failures.push(label);
}

function runWrangler(args) {
  const result = spawnSync(process.execPath, [wranglerCli, ...args], {
    cwd: backendDirectory,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${result.error?.message ?? result.stderr?.trim() ?? 'Wrangler exited unsuccessfully'}`,
    );
  }
  return result.stdout.trim();
}

function parseJsonOutput(output, description) {
  const start = output.indexOf('[');
  if (start < 0) throw new Error(`${description} did not return JSON.`);
  return JSON.parse(output.slice(start));
}

function readHealthUrl() {
  if (process.env.PROD_API_URL) return process.env.PROD_API_URL.trim();
  return productionApiUrl;
}

function checkWranglerConfig() {
  const config = readFileSync(path.join(backendDirectory, 'wrangler.toml'), 'utf8');
  const checks = [
    ['Worker name', /^name\s*=\s*"mboa-messenger-api"\s*$/m],
    ['workers.dev compatibility', /^workers_dev\s*=\s*true\s*$/m],
    ['Preview URLs disabled', /^preview_urls\s*=\s*false\s*$/m],
    ['D1 binding', /binding\s*=\s*"DB"/],
    ['D1 database', /database_name\s*=\s*"mboa-messenger-db"/],
    ['D1 production ID', /database_id\s*=\s*"450093c6-3568-4045-a46f-6936f8baaf1e"/],
    ['Production CORS origins', /CORS_ORIGINS\s*=\s*"https:\/\/mboa-messenger\.pages\.dev,https:\/\/mboamessenger\.com"/],
    ['First-party Web session origin', /WEB_SESSION_ORIGIN\s*=\s*"https:\/\/mboamessenger\.com"/],
    ['Custom API origin', /WEB_API_ORIGIN\s*=\s*"https:\/\/api\.mboamessenger\.com"/],
    ['Custom Worker domain', /\[\[routes\]\]\s*pattern\s*=\s*"api\.mboamessenger\.com"\s*custom_domain\s*=\s*true/s],
    ['R2 binding', /binding\s*=\s*"STATUS_MEDIA"/],
    ['R2 bucket', /bucket_name\s*=\s*"mboa-status-media"/],
    ['Durable Object binding', /name\s*=\s*"CONVERSATIONS"[\s\S]*?class_name\s*=\s*"ConversationHub"/],
    ['Push delivery registry binding', /name\s*=\s*"PUSH_DELIVERIES"[\s\S]*?class_name\s*=\s*"PushDeliveryRegistry"/],
    ['Version metadata binding', /version_metadata\s*=\s*\{\s*binding\s*=\s*"CF_VERSION_METADATA"\s*\}/],
  ];
  for (const [label, pattern] of checks) {
    report(pattern.test(config), `Wrangler ${label}`);
  }
  return config;
}

console.log(`Contrôle de production — Worker ${worker}, D1 ${database} (--remote)`);
const wranglerConfig = checkWranglerConfig();

try {
  const output = runWrangler(['d1', 'migrations', 'list', database, '--remote']);
  const pending = [...output.matchAll(/^[|│]\s*(\d{4}_[^|│]+\.sql)\s*[|│]$/gm)].map(
    (match) => match[1].trim(),
  );
  const noPending = /No migrations to apply/i.test(output);
  report(noPending, 'Migrations D1', noPending ? manifest.schemaVersion : `en attente: ${pending.join(', ') || 'sortie Wrangler à examiner'}`);
} catch (error) {
  report(false, 'Migrations D1', error.message);
}

try {
  const sql =
    "SELECT type, name FROM sqlite_master " +
    "WHERE (type = 'table' AND name NOT IN ('d1_migrations', '_cf_KV') AND name NOT LIKE 'sqlite_%') " +
    "OR (type = 'index' AND name NOT LIKE 'sqlite_autoindex_%') " +
    'ORDER BY type, name;';
  const output = runWrangler([
    'd1',
    'execute',
    database,
    '--remote',
    '--command',
    sql,
    '--json',
  ]);
  const rows = parseJsonOutput(output, 'D1 object query')[0]?.results ?? [];
  const actualTables = new Set(
    rows.filter((row) => row.type === 'table').map((row) => row.name),
  );
  const actualIndexes = new Set(
    rows.filter((row) => row.type === 'index').map((row) => row.name),
  );
  const missingTables = manifest.tables.filter((name) => !actualTables.has(name));
  const extraTables = [...actualTables].filter((name) => !manifest.tables.includes(name));
  const missingIndexes = manifest.indexes.filter((name) => !actualIndexes.has(name));
  const extraIndexes = [...actualIndexes].filter((name) => !manifest.indexes.includes(name));
  report(
    missingTables.length === 0 && extraTables.length === 0,
    'Tables D1',
    [...missingTables.map((name) => `absente ${name}`), ...extraTables.map((name) => `en trop ${name}`)].join('; ') ||
      `${actualTables.size} tables conformes`,
  );
  report(
    missingIndexes.length === 0 && extraIndexes.length === 0,
    'Index D1',
    [...missingIndexes.map((name) => `absent ${name}`), ...extraIndexes.map((name) => `en trop ${name}`)].join('; ') ||
      `${actualIndexes.size} index conformes`,
  );

  const requiredTables = Object.keys(manifest.requiredColumns);
  const pragmaSql = requiredTables
    .map((table) => {
      if (!/^[a-z_][a-z0-9_]*$/i.test(table)) {
        throw new Error(`Invalid table identifier in manifest: ${table}`);
      }
      return `PRAGMA table_info("${table}");`;
    })
    .join(' ');
  const pragmaOutput = runWrangler([
    'd1',
    'execute',
    database,
    '--remote',
    '--command',
    pragmaSql,
    '--json',
  ]);
  const pragmaResults = parseJsonOutput(pragmaOutput, 'D1 columns query');
  const missingColumns = [];
  requiredTables.forEach((table, index) => {
    const actualColumns = new Set(
      (pragmaResults[index]?.results ?? []).map((column) => column.name),
    );
    for (const column of manifest.requiredColumns[table]) {
      if (!actualColumns.has(column)) missingColumns.push(`${table}.${column}`);
    }
  });
  report(
    missingColumns.length === 0,
    'Colonnes D1 requises',
    missingColumns.join(', ') || `${requiredTables.length} tables vérifiées`,
  );
} catch (error) {
  report(false, 'Schéma D1', error.message);
}

try {
  const secrets = parseJsonOutput(
    runWrangler(['secret', 'list', '--name', worker, '--format', 'json']),
    'Worker secret list',
  );
  const secretNames = new Set(secrets.map((secret) => secret.name));
  const missingSecrets = ['JWT_SECRET', 'RESEND_API_KEY'].filter(
    (name) => !secretNames.has(name),
  );
  report(
    missingSecrets.length === 0,
    'Secrets Worker (noms uniquement)',
    missingSecrets.length ? `absent(s): ${missingSecrets.join(', ')}` : 'JWT_SECRET et RESEND_API_KEY présents',
  );
} catch (error) {
  report(false, 'Secrets Worker', error.message);
}

try {
  const baseUrl = readHealthUrl().replace(/\/+$/, '');
  const parsedUrl = new URL(baseUrl);
  if (parsedUrl.protocol !== 'https:') {
    throw new Error('L’URL de production doit utiliser HTTPS.');
  }
  const response = await fetch(`${baseUrl}/api/health`, {
    signal: AbortSignal.timeout(10_000),
  });
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`GET /api/health n’a pas renvoyé un JSON valide (HTTP ${response.status}).`);
  }
  const data = body?.data;
  const healthy =
    response.ok &&
    data?.status === 'ok' &&
    data?.schema_version?.expected === manifest.schemaVersion &&
    data?.schema_version?.applied === manifest.schemaVersion &&
    data?.schema_version?.status === 'ok' &&
    data?.d1?.status === 'ok' &&
    data?.bindings?.r2 === true &&
    data?.bindings?.durable_objects === true &&
    data?.bindings?.push_delivery_registry === true;
  report(
    healthy,
    'Route santé Worker',
    healthy
      ? `HTTP ${response.status}, version ${data.version?.id ?? 'non fournie'}`
      : `HTTP ${response.status}; route absente, schéma non conforme ou binding indisponible`,
  );
} catch (error) {
  report(false, 'Route santé Worker', error.message);
}

try {
  const baseUrl = readHealthUrl().replace(/\/+$/, '');
  const originsValue = wranglerConfig.match(/^CORS_ORIGINS\s*=\s*"([^"]+)"/m)?.[1];
  if (!originsValue) throw new Error('CORS_ORIGINS is missing from wrangler.toml.');
  const origins = originsValue.split(',').map((origin) => origin.trim()).filter(Boolean);
  const results = await Promise.all(
    origins.map(async (origin) => {
      const response = await fetch(`${baseUrl}/api/health`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization,content-type,x-csrf-token',
        },
        signal: AbortSignal.timeout(10_000),
      });
      const allowOrigin = response.headers.get('access-control-allow-origin') === origin;
      const allowMethods = (response.headers.get('access-control-allow-methods') ?? '')
        .toUpperCase()
        .split(',')
        .map((method) => method.trim())
        .includes('GET');
      const allowHeaders = (response.headers.get('access-control-allow-headers') ?? '')
        .toLowerCase();
      const allowCredentials = response.headers.get('access-control-allow-credentials') === 'true';
      return {
        origin,
        ok:
          response.ok &&
          allowOrigin &&
          allowMethods &&
          allowCredentials &&
          allowHeaders.includes('authorization') &&
          allowHeaders.includes('content-type') &&
          allowHeaders.includes('x-csrf-token'),
      };
    }),
  );
  const denied = results.filter((result) => !result.ok).map((result) => result.origin);
  report(
    denied.length === 0,
    'CORS prévol Worker',
    denied.length ? `refusé pour ${denied.join(', ')}` : `${results.length} origines autorisées`,
  );
} catch (error) {
  report(false, 'CORS prévol Worker', error.message);
}

console.log(`\nRésultat : ${failures.length ? `${failures.length} contrôle(s) à corriger.` : 'production conforme.'}`);
if (failures.length) process.exitCode = 1;
