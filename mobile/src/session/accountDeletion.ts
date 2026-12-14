import { Image as ExpoImage } from 'expo-image';
import { useAuthStore } from '../store/auth';
import { clearLocalData } from '../data/localDatabase';
import { stopOfflineSync } from '../data/syncService';
import { cancelInFlightApiRequests } from '../api/client';
import { clearLocalPushRegistration } from '../notifications/pushService';
import { realtimeSocketManager } from '../realtime/socketManager';
import { abortSessionRequests, useSessionLifecycleStore } from '../store/sessionLifecycle';
import { useSyncStore } from '../store/sync';

export async function finishDeletedAccountSession(showSuccess = false): Promise<void> {
  try {
    useSessionLifecycleStore.getState().beginSessionTermination();
  } catch (error) {
    console.warn('Impossible de terminer proprement la session du compte supprimé.', error);
  }
  try {
    realtimeSocketManager.stopAllForSessionTermination();
  } catch (error) {
    console.warn('Impossible d’arrêter immédiatement le temps réel du compte supprimé.', error);
  }
  try {
    cancelInFlightApiRequests();
    abortSessionRequests();
  } catch (error) {
    console.warn('Impossible d’annuler toutes les requêtes du compte supprimé.', error);
  }
  try {
    await stopOfflineSync();
  } catch (error) {
    console.warn('Impossible d’arrêter complètement la synchronisation du compte supprimé.', error);
  }

  try {
    await clearLocalPushRegistration();
  } catch (error) {
    console.warn('Impossible de vider entièrement les notifications locales du compte supprimé.', error);
  }
  try {
    await clearLocalData();
  } catch (error) {
    console.warn('Impossible d’effacer entièrement la base locale du compte supprimé.', error);
  }
  try {
    await realtimeSocketManager.clearDeviceIdentity();
  } catch (error) {
    console.warn('Impossible d’effacer l’identifiant temps réel local.', error);
  }
  try {
    await Promise.all([ExpoImage.clearMemoryCache(), ExpoImage.clearDiskCache()]);
  } catch (error) {
    console.warn('Impossible de vider entièrement le cache média local.', error);
  }

  useSyncStore.getState().setOnline(null);
  useSyncStore.getState().setSyncing(false);
  useSyncStore.getState().setLastSyncedAt('');
  useSyncStore.getState().setUploadProgress(null, null);
  useAuthStore.getState().clearAccountSession();
  try {
    const completedLifecycle = useSessionLifecycleStore.getState();
    completedLifecycle.clearRemoteAccountDeletion();
    if (showSuccess) completedLifecycle.showAccountDeletionSuccess();
  } catch (error) {
    console.warn('Impossible de préparer le message de confirmation de suppression.', error);
  }
}
