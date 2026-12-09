import { getLocalPreference, setLocalPreference } from './localDatabase';

export type CachedBlockedContact = {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  createdAt: string;
};

function isContact(value: unknown): value is CachedBlockedContact {
  if (typeof value !== 'object' || value === null) return false;
  const contact = value as Record<string, unknown>;
  return typeof contact.userId === 'string'
    && typeof contact.displayName === 'string'
    && (typeof contact.avatarUrl === 'string' || contact.avatarUrl === null)
    && typeof contact.createdAt === 'string';
}

export async function updateBlockedContactCache(
  ownerId: string,
  userId: string,
  blocked: boolean,
  contact?: Omit<CachedBlockedContact, 'createdAt'>,
): Promise<void> {
  const idsKey = `blocked-user-ids:${ownerId}`;
  const contactsKey = `blocked-contacts:${ownerId}`;
  const [cachedIds, cachedContacts] = await Promise.all([
    getLocalPreference(idsKey),
    getLocalPreference(contactsKey),
  ]);
  const ids = new Set(
    Array.isArray(cachedIds)
      ? cachedIds.filter((id): id is string => typeof id === 'string')
      : [],
  );
  const contacts = Array.isArray(cachedContacts) ? cachedContacts.filter(isContact) : [];
  if (blocked) {
    ids.add(userId);
    if (contact) {
      const existing = contacts.find((item) => item.userId === userId);
      const updated: CachedBlockedContact = {
        ...contact,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      const index = contacts.findIndex((item) => item.userId === userId);
      if (index < 0) contacts.push(updated);
      else contacts[index] = updated;
    }
  } else {
    ids.delete(userId);
    for (let index = contacts.length - 1; index >= 0; index -= 1) {
      if (contacts[index].userId === userId) contacts.splice(index, 1);
    }
  }
  await Promise.all([
    setLocalPreference(idsKey, [...ids]),
    setLocalPreference(contactsKey, contacts),
  ]);
}

export async function replaceBlockedContactsCache(
  ownerId: string,
  contacts: CachedBlockedContact[],
): Promise<void> {
  await Promise.all([
    setLocalPreference(`blocked-user-ids:${ownerId}`, contacts.map((item) => item.userId)),
    setLocalPreference(`blocked-contacts:${ownerId}`, contacts),
  ]);
}
