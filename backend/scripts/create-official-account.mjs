import { pbkdf2Sync, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const target = process.argv[2];
if (target !== '--local' && target !== '--remote') {
  console.error('Usage: npm run create:official -- --local|--remote');
  process.exit(2);
}

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%_-';
const password = Array.from({ length: 32 }, () => alphabet[randomInt(alphabet.length)]).join('');
const salt = randomBytes(16);
const digest = pbkdf2Sync(password, salt, 100_000, 32, 'sha256');
const encode = (value) => value.toString('base64url');
const passwordHash = `pbkdf2-sha256$100000$${encode(salt)}$${encode(digest)}`;
const id = randomUUID();
const phone = `internal:${id}`;
const sql = `INSERT INTO users (id, username, phone_number, display_name, password_hash, language, role, is_verified, avatar_url) VALUES ('${id}', 'mboa.messenger', '${phone}', 'Mboa Messenger', '${passwordHash}', 'fr', 'admin', 1, 'https://mboamessenger.com/mboa-logo.png');`;
const backendDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(backendDirectory, '..');
const wranglerCli = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const result = spawnSync(process.execPath, [
  wranglerCli,
  'd1',
  'execute',
  'mboa-messenger-db',
  target,
  '--command',
  sql,
], { cwd: backendDirectory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

if (result.error || result.status !== 0) {
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) console.error(result.error.message);
  console.error('Official account was not created; no password was displayed.');
  process.exit(result.status ?? 1);
}

console.log(`Compte officiel créé (${target === '--local' ? 'local' : 'production'}). Mot de passe — affiche une seule fois :\n${password}`);
