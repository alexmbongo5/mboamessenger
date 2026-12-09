import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import type { LegalAcceptance } from '../config/legal';
import { TERMS_VERSION } from '../config/legal';

const STORAGE_KEY = 'mboa-legal-acceptance';

function getBrowserStorage(): Storage {
  if (typeof window === 'undefined') {
    throw new Error('Le stockage local du navigateur est indisponible.');
  }
  return window.localStorage;
}

async function readStoredValue(): Promise<string | null> {
  if (Platform.OS === 'web') return getBrowserStorage().getItem(STORAGE_KEY);
  return SecureStore.getItemAsync(STORAGE_KEY);
}

async function writeStoredValue(value: string): Promise<void> {
  if (Platform.OS === 'web') {
    getBrowserStorage().setItem(STORAGE_KEY, value);
    return;
  }
  await SecureStore.setItemAsync(STORAGE_KEY, value);
}

export async function readLegalAcceptance(): Promise<LegalAcceptance | null> {
  const storedValue = await readStoredValue();
  if (storedValue === null) return null;

  let acceptance: unknown;
  try {
    acceptance = JSON.parse(storedValue);
  } catch {
    throw new Error('Les informations d’acceptation enregistrées sont illisibles.');
  }

  if (
    typeof acceptance !== 'object'
    || acceptance === null
    || !('termsVersion' in acceptance)
    || typeof acceptance.termsVersion !== 'string'
    || !('termsAcceptedAt' in acceptance)
    || typeof acceptance.termsAcceptedAt !== 'string'
    || Number.isNaN(Date.parse(acceptance.termsAcceptedAt))
  ) {
    throw new Error('Les informations d’acceptation enregistrées sont invalides.');
  }

  return {
    termsVersion: acceptance.termsVersion,
    termsAcceptedAt: acceptance.termsAcceptedAt,
  };
}

export async function saveLegalAcceptance(): Promise<LegalAcceptance> {
  const acceptance: LegalAcceptance = {
    termsVersion: TERMS_VERSION,
    termsAcceptedAt: new Date().toISOString(),
  };
  await writeStoredValue(JSON.stringify(acceptance));
  return acceptance;
}
