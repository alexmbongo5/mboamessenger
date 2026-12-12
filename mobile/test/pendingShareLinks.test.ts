import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const secureStoreMocks = vi.hoisted(() => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock('expo-secure-store', () => secureStoreMocks);
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));

import {
  clearPendingAccountLink,
  getPendingAccountLink,
  savePendingAccountLink,
} from '../src/share/pendingAccountLink';
import {
  clearPendingPostLink,
  getPendingPostLink,
  savePendingPostLink,
} from '../src/share/pendingPostLink';

describe('pending share links on web', () => {
  let values: Map<string, string>;

  beforeEach(() => {
    values = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    secureStoreMocks.deleteItemAsync.mockReset();
    secureStoreMocks.getItemAsync.mockReset();
    secureStoreMocks.setItemAsync.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stores, reads, and clears a pending account link in browser storage', async () => {
    await savePendingAccountLink('Alice.Example');
    expect(await getPendingAccountLink()).toBe('alice.example');
    await clearPendingAccountLink();
    expect(await getPendingAccountLink()).toBeNull();
    expect(secureStoreMocks.getItemAsync).not.toHaveBeenCalled();
  });

  it('stores, reads, and clears a pending post link in browser storage', async () => {
    const postId = '123e4567-e89b-42d3-a456-426614174000';
    await savePendingPostLink(postId);
    expect(await getPendingPostLink()).toBe(postId);
    await clearPendingPostLink();
    expect(await getPendingPostLink()).toBeNull();
    expect(secureStoreMocks.getItemAsync).not.toHaveBeenCalled();
  });
});
