import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

if (process.env.EAS_BUILD_PROFILE !== 'production-apk') {
  process.exit(0);
}

const packageJsonPath = path.resolve('package.json');
const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'));
const expo = packageJson.expo ?? {};
const autolinking = expo.autolinking ?? {};
const android = autolinking.android ?? {};
const exclude = new Set(android.exclude ?? []);

for (const moduleName of [
  'expo-dev-client',
  'expo-dev-launcher',
  'expo-dev-menu',
  'expo-dev-menu-interface',
  'expo-manifests',
]) {
  exclude.add(moduleName);
}

packageJson.expo = {
  ...expo,
  autolinking: {
    ...autolinking,
    android: {
      ...android,
      exclude: [...exclude],
    },
  },
};

await writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
