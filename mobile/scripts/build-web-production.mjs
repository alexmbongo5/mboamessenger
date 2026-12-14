import {
  copyFileSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const mobileDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const root = path.dirname(mobileDirectory);
const expectedApiUrl = 'https://api.mboamessenger.com';
const apiUrl = process.env.EXPO_PUBLIC_API_URL?.trim() || expectedApiUrl;
if (apiUrl.replace(/\/+$/, '') !== expectedApiUrl) {
  throw new Error(`Production Web builds must target ${expectedApiUrl}.`);
}

const expoCli = path.join(root, 'node_modules', 'expo', 'bin', 'cli');
const build = spawnSync(
  process.execPath,
  [expoCli, 'export', '--platform', 'web', '--clear'],
  {
    cwd: mobileDirectory,
    env: {
      ...process.env,
      EXPO_NO_DOTENV: '1',
      EXPO_PUBLIC_API_URL: expectedApiUrl,
    },
    stdio: 'inherit',
    windowsHide: true,
  },
);
if (build.error || build.status !== 0) {
  throw new Error(build.error?.message ?? 'Expo Web export failed.');
}

const outputDirectory = path.join(mobileDirectory, 'dist');
for (const [source, target] of [
  ['conditions.html', 'conditions.html'],
  ['conditions.html', 'condition.html'],
  ['politique.html', 'politique.html'],
]) {
  copyFileSync(path.join(root, source), path.join(outputDirectory, target));
}

for (const requiredFile of [
  '_redirects',
  '_headers',
  'index.html',
  'mboa-logo.png',
  'condition.html',
  'conditions.html',
  'politique.html',
]) {
  if (!statSync(path.join(outputDirectory, requiredFile), { throwIfNoEntry: false })) {
    throw new Error(`Web export is missing ${requiredFile}; Pages deployment is unsafe.`);
  }
}

const redirects = readFileSync(path.join(outputDirectory, '_redirects'), 'utf8');
const headers = readFileSync(path.join(outputDirectory, '_headers'), 'utf8');
const privacyRewriteIndex = redirects.indexOf('/confidentialite /politique 200');
const nodeModulesRewriteIndex = redirects.indexOf(
  '/assets/node_modules/* /assets/_node_modules/:splat 200',
);
const sharedAccountRewriteIndex = redirects.indexOf('/u/* /404.html 404');
const appRewriteIndex = redirects.indexOf('/* /index.html 200');
if (
  privacyRewriteIndex < 0
  || nodeModulesRewriteIndex < 0
  || sharedAccountRewriteIndex < 0
  || appRewriteIndex < 0
  || privacyRewriteIndex > appRewriteIndex
  || nodeModulesRewriteIndex > appRewriteIndex
  || sharedAccountRewriteIndex > appRewriteIndex
) {
  throw new Error('Web export is missing a required Pages rewrite.');
}
if (!/\/\*\r?\n  Cache-Control: no-cache, no-store, must-revalidate/.test(headers)) {
  throw new Error('Web export does not disable caching for SPA routes.');
}

const staticDirectory = path.join(outputDirectory, '_expo', 'static', 'js', 'web');
const indexPath = path.join(outputDirectory, 'index.html');
const indexHtml = readFileSync(indexPath, 'utf8');
const entryScript = indexHtml.match(
  /<script src="(\/_expo\/static\/js\/web\/entry-[^"]+\.js)" defer><\/script>/,
);
if (!entryScript) {
  throw new Error('Web export is missing its entry bundle reference.');
}
const entryBundlePath = path.join(
  outputDirectory,
  ...entryScript[1].split('/').filter(Boolean),
);
if (!statSync(entryBundlePath, { throwIfNoEntry: false })?.size) {
  throw new Error('Web export references a missing entry bundle.');
}
const versionedIndex = indexHtml.replace(
  entryScript[1],
  `${entryScript[1]}?build=${Date.now().toString(36)}`,
);
writeFileSync(indexPath, versionedIndex);

const bundledNodeModulesDirectory = path.join(outputDirectory, 'assets', 'node_modules');
const normalizedNodeModulesDirectory = path.join(
  outputDirectory,
  'assets',
  '_node_modules',
);
const bundledNodeModulesExists = statSync(
  bundledNodeModulesDirectory,
  { throwIfNoEntry: false },
);
const normalizedNodeModulesExists = statSync(
  normalizedNodeModulesDirectory,
  { throwIfNoEntry: false },
);
if (bundledNodeModulesExists && normalizedNodeModulesExists) {
  throw new Error('The Web export contains both node_modules asset directories.');
}
if (bundledNodeModulesExists) {
  renameSync(bundledNodeModulesDirectory, normalizedNodeModulesDirectory);
} else if (!normalizedNodeModulesExists) {
  throw new Error('The Web export is missing its node_modules asset directory.');
}
const fontAsset = path.join(
  normalizedNodeModulesDirectory,
  '@expo-google-fonts',
  'inter',
  '400Regular',
  'Inter_400Regular.51b6ad87261f18b6433ec52871ddfabc.ttf',
);
if (!statSync(fontAsset, { throwIfNoEntry: false })?.size) {
  throw new Error('The Web export is missing the Inter font asset.');
}
const bundleFiles = readdirSync(staticDirectory)
  .filter((name) => name.endsWith('.js'))
  .map((name) => path.join(staticDirectory, name));
const bundles = bundleFiles.map((file) => readFileSync(file, 'utf8'));
const bundleText = bundles.join('\n');
if (!bundleFiles.length || !bundleText.includes(expectedApiUrl)) {
  throw new Error('The Web bundle does not contain the expected production API URL.');
}
if (!bundleText.includes('/assets/_node_modules/@expo-google-fonts/inter/400Regular/')) {
  throw new Error('The Web bundle is missing the expected Inter font asset reference.');
}
if (/localhost:(?:8081|8787)|127\.0\.0\.1(?::\d+)?|http:\/\/mboa-messenger-api/i.test(bundleText)) {
  throw new Error('The Web bundle contains a development or insecure API URL.');
}

console.log(`Web export verified at ${outputDirectory}`);
console.log(`API: ${expectedApiUrl}; Pages redirects, legal pages, headers, and no-cache index are present.`);
