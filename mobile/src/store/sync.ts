import { create } from 'zustand';

type SyncState = {
  isOnline: boolean | null;
  isSyncing: boolean;
  lastSyncedAt: string | null;
  uploadingMessageId: string | null;
  uploadProgress: number | null;
  setOnline: (isOnline: boolean | null) => void;
  setSyncing: (isSyncing: boolean) => void;
  setLastSyncedAt: (lastSyncedAt: string) => void;
  setUploadProgress: (messageId: string | null, progress: number | null) => void;
};

export const useSyncStore = create<SyncState>((set) => ({
  isOnline: null,
  isSyncing: false,
  lastSyncedAt: null,
  uploadingMessageId: null,
  uploadProgress: null,
  setOnline: (isOnline) => set({ isOnline }),
  setSyncing: (isSyncing) => set({ isSyncing }),
  setLastSyncedAt: (lastSyncedAt) => set({ lastSyncedAt }),
  setUploadProgress: (uploadingMessageId, uploadProgress) => set({ uploadingMessageId, uploadProgress }),
}));
