import { create } from 'zustand';

const activeSessionRequests = new Set<AbortController>();

type SessionLifecycleState = {
  sessionEnded: boolean;
  accountDeletionSuccess: boolean;
  accountDeletedRemotely: boolean;
  beginSessionTermination: () => void;
  showAccountDeletionSuccess: () => void;
  clearAccountDeletionSuccess: () => void;
  reportRemoteAccountDeletion: () => void;
  clearRemoteAccountDeletion: () => void;
  resetSession: () => void;
};

export const useSessionLifecycleStore = create<SessionLifecycleState>((set) => ({
  sessionEnded: false,
  accountDeletionSuccess: false,
  accountDeletedRemotely: false,
  beginSessionTermination: () => set({ sessionEnded: true }),
  showAccountDeletionSuccess: () => set({ accountDeletionSuccess: true }),
  clearAccountDeletionSuccess: () => set({ accountDeletionSuccess: false }),
  reportRemoteAccountDeletion: () => set({ accountDeletedRemotely: true }),
  clearRemoteAccountDeletion: () => set({ accountDeletedRemotely: false }),
  resetSession: () => set({
    sessionEnded: false,
    accountDeletionSuccess: false,
    accountDeletedRemotely: false,
  }),
}));

export function isSessionTerminated(): boolean {
  return useSessionLifecycleStore.getState().sessionEnded;
}

export async function fetchSessionResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  if (isSessionTerminated()) {
    const error = new Error('The session has ended.');
    error.name = 'AbortError';
    throw error;
  }

  const controller = new AbortController();
  const externalSignal = init?.signal;
  const abortFromExternalSignal = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    abortFromExternalSignal();
  } else {
    externalSignal?.addEventListener('abort', abortFromExternalSignal, { once: true });
  }
  activeSessionRequests.add(controller);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    activeSessionRequests.delete(controller);
    externalSignal?.removeEventListener('abort', abortFromExternalSignal);
  }
}

export function abortSessionRequests(): void {
  for (const controller of activeSessionRequests) controller.abort();
  activeSessionRequests.clear();
}
