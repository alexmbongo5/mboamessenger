import { DatabaseSync } from 'node:sqlite';

const database = new DatabaseSync('backend/.wrangler/state/v3/d1/expo-go-mboa-local.sqlite');
const migrations = database.prepare('SELECT name FROM d1_migrations ORDER BY id').all()
  .map((row) => row.name);
const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  .map((row) => row.name);
console.log(JSON.stringify({ migrations, ndoloTables: tables.filter((name) => name.startsWith('ndolo_')) }));