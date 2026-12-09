import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const backendDirectory = path.join(root, 'backend');
const wranglerCli = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const database = 'mboa-messenger-db';
const worker = 'mboa-messenger-api';
const backupDirectory =
  process.env.MBOA_D1_BACKUP_DIR ?? path.join(homedir(), 'mboa-d1-backups');
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupFile = path.join(
  backupDirectory,
  `mboa-messenger-db-before-deploy-${timestamp}.sql`,
);

function runWrangler(args, { quiet = false } = {}) {
  const result = spawnSync(process.execPath, [wranglerCli, ...args], {
    cwd: backendDirectory,
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    if (quiet) {
      throw new Error(
        'Wrangler failed. Its output was withheld because D1 export output can contain a temporary signed download URL.',
      );
    }
    throw new Error(result.error?.message ?? 'Wrangler exited unsuccessfully.');
  }
  if (!quiet) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  return result.stdout?.trim() ?? '';
}

function confirm(message) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Le déploiement de production exige un terminal interactif.');
  }
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  return readline.question(`${message}\nTape exactement OUI pour continuer : `).finally(() => readline.close());
}

let migrationStatus;
try {
  migrationStatus = runWrangler([
    'd1',
    'migrations',
    'list',
    database,
    '--remote',
  ]);
} catch (error) {
  console.error(`Impossible de vérifier les migrations de production : ${error.message}`);
  process.exit(1);
}
const pendingMigrations = [
  ...migrationStatus.matchAll(/^[|│]\s*(\d{4}_[^|│]+\.sql)\s*[|│]$/gm),
].map((match) => match[1].trim());
if (!pendingMigrations.length && !/No migrations to apply/i.test(migrationStatus)) {
  console.error('Sortie de migration Wrangler non reconnue ; déploiement annulé par sécurité.');
  process.exit(1);
}

const answer = await confirm(
  `Cible : Worker ${worker} et D1 ${database} en production (--remote).\n` +
    `Migrations en attente : ${pendingMigrations.length ? pendingMigrations.join(', ') : 'aucune'}.\n` +
    `Actions : export SQL vers ${backupFile}, application des migrations en attente, déploiement Worker, puis npm run check:prod.\n` +
    'Cette opération modifie la production.',
);

if (answer.trim() !== 'OUI') {
  console.log('Déploiement annulé ; aucune commande de production exécutée.');
  process.exit(0);
}

try {
  mkdirSync(backupDirectory, { recursive: true });
  console.log(`Sauvegarde D1 de production vers ${backupFile}`);
  runWrangler(
    ['d1', 'export', database, '--remote', '--output', backupFile],
    { quiet: true },
  );
  if (statSync(backupFile).size === 0) {
    throw new Error('La sauvegarde D1 est vide ; le déploiement est annulé.');
  }

  runWrangler(['d1', 'migrations', 'apply', database, '--remote']);
  runWrangler(['deploy', '--name', worker]);
} catch (error) {
  console.error(`Déploiement interrompu : ${error.message}`);
  process.exit(1);
}

const check = spawnSync(
  process.execPath,
  [path.join(root, 'scripts', 'check-prod.mjs')],
  { cwd: root, stdio: 'inherit', windowsHide: true },
);
if (check.error || check.status !== 0) {
  console.error('Le Worker a été déployé, mais le contrôle post-déploiement a échoué.');
  process.exitCode = 1;
}
