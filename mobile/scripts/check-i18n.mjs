import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const localesDirectory = path.resolve(scriptDirectory, '../src/i18n/locales');
const localeEntries = await readdir(localesDirectory, { withFileTypes: true });
const languages = localeEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
const baseLanguage = languages.includes('fr') ? 'fr' : languages[0];
let hasErrors = false;

if (!baseLanguage) {
  console.error('No translation language folders found.');
  process.exit(1);
}

async function loadResources(language) {
  const directory = path.join(localesDirectory, language);
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name).sort();
  const resources = new Map();
  for (const file of files) {
    try {
      resources.set(file, JSON.parse(await readFile(path.join(directory, file), 'utf8')));
    } catch (error) {
      hasErrors = true;
      console.error(`${language}/${file}: invalid JSON`, error);
    }
  }
  return { files, resources };
}

function flattenKeys(value, prefix = '') {
  return Object.entries(value).flatMap(([key, child]) => {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    return child !== null && typeof child === 'object' && !Array.isArray(child)
      ? flattenKeys(child, fullKey)
      : [fullKey];
  });
}

const base = await loadResources(baseLanguage);
for (const language of languages.filter((entry) => entry !== baseLanguage)) {
  const current = await loadResources(language);
  const missingFiles = base.files.filter((file) => !current.files.includes(file));
  const extraFiles = current.files.filter((file) => !base.files.includes(file));
  if (missingFiles.length || extraFiles.length) {
    hasErrors = true;
    console.error(`${language}: translation files differ from ${baseLanguage}`, {
      missingFiles,
      extraFiles,
    });
  }

  for (const file of base.files.filter((entry) => current.resources.has(entry))) {
    const baseKeys = flattenKeys(base.resources.get(file));
    const currentKeys = flattenKeys(current.resources.get(file));
    const missing = baseKeys.filter((key) => !currentKeys.includes(key));
    const extra = currentKeys.filter((key) => !baseKeys.includes(key));
    if (missing.length || extra.length) {
      hasErrors = true;
      console.error(`${language}/${file}: translation keys differ from ${baseLanguage}`, {
        missing,
        extra,
      });
    }
  }
}

if (hasErrors) process.exit(1);
console.log(`Translation files and keys are complete across: ${languages.join(', ')}.`);
