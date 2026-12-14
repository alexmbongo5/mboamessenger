import * as Network from 'expo-network';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { AppState, Platform } from 'react-native';
import {
  openInboxSocket,
  parseConversationSocketEvent,
  syncApi,
  type ConversationMessage,
  type ConversationSocketEvent,
} from '../api/client';
import {
  advanceRealtimeCursor,
  advanceSyncCursor,
  applyRealtimeConversationEvent,
  applySyncEvents,
  getRealtimeCursor,
  getSyncCursor,
} from '../data/localDatabase';
import { registerRealtimeMessageSender, wakeSync } from '../data/syncService';
import { updateServerClock } from '../lib/dateTime';
import { isSessionTerminated, useSessionLifecycleStore } from '../store/sessionLifecycle';

export type RealtimeConnectionStatus = 'connecting' | 'connected' | 'offline';
type EventListener = (event: ConversationSocketEvent) => void | Promise<void>;
type StatusListener = (status: RealtimeConnectionStatus) => void;

type Subscriber = {
  onEvent: EventListener;
  onStatus?: StatusListener;
};

type PendingMessageSend = {
  resolve: (message: ConversationMessage | null) => void;
  reject: (error: Error) => void;
  promise: Promise<ConversationMessage | null>;
  clientStartedAt?: number;
  clientSentAt?: number;
  timeout?: ReturnType<typeof setTimeout>;
};

type PendingReceipt = {
  conversationId: string;
  throughMessageId: string;
  throughSeq: number;
  status: 'delivered' | 'read';
  source: 'websocket' | 'resync';
  lastSentAt?: number;
};

type PresenceState = {
  online: boolean;
  lastSeenAt?: string | null;
};

type InboxConnection = {
  userId: string;
  accessToken: string;
  deviceId: string;
  connectionId?: string;
  connectedAt?: number;
  closeInitiator?: string;
  subscribers: Set<Subscriber>;
  socket?: WebSocket;
  connecting: boolean;
  connectAbortController?: AbortController;
  retryTimer?: ReturnType<typeof setTimeout>;
  heartbeatTimer?: ReturnType<typeof setTimeout>;
  retryAttempt: number;
  reconnectCount: number;
  generation: number;
  cursor: number;
  status: RealtimeConnectionStatus;
  incoming: Promise<void>;
  lastPongAt: number;
  pendingMessageSends: Map<string, PendingMessageSend>;
  pendingReceipts: Map<string, PendingReceipt>;
  receiptTimer?: ReturnType<typeof setTimeout>;
};

const maximumReconnectDelay = 15_000;
const heartbeatInterval = 30_000;
const heartbeatTimeout = 65_000;
const messageAckTimeout = 10_000;
const realtimeDeviceIdKey = 'mboa.realtime.device-id';
const realtimeDeviceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let realtimeDeviceIdPromise: Promise<string> | undefined;

function getRealtimeDeviceId(): Promise<string> {
  if (!realtimeDeviceIdPromise) {
    realtimeDeviceIdPromise = (async () => {
      try {
        const storedId = Platform.OS === 'web'
          ? typeof localStorage === 'undefined' ? null : localStorage.getItem(realtimeDeviceIdKey)
          : await SecureStore.getItemAsync(realtimeDeviceIdKey);
        if (storedId && realtimeDeviceIdPattern.test(storedId)) return storedId;

        const deviceId = Crypto.randomUUID();
        if (Platform.OS === 'web') {
          if (typeof localStorage === 'undefined') throw new Error('Browser storage is unavailable.');
          localStorage.setItem(realtimeDeviceIdKey, deviceId);
        } else {
          await SecureStore.setItemAsync(realtimeDeviceIdKey, deviceId);
        }

        return deviceId;
      } catch (error) {
        console.warn('Impossible de conserver l’identifiant de cet appareil pour le temps réel.', error);
        return Crypto.randomUUID();
      }
    })();
  }
  return realtimeDeviceIdPromise;
}

class RealtimeSocketManager {
  private readonly connections = new Map<string, InboxConnection>();
  private readonly presenceStates = new Map<string, PresenceState>();
  private networkAvailable = true;
  private appIsActive = true;
  private lifecycleStarted = false;
  private networkSubscription?: ReturnType<typeof Network.addNetworkStateListener>;
  private appStateSubscription?: ReturnType<typeof AppState.addEventListener>;
  private visibilityListener?: () => void;
  private onlineListener?: () => void;
  private offlineListener?: () => void;

  stopAllForSessionTermination(): void {
    for (const connection of this.connections.values()) {
      connection.generation += 1;
      connection.connectAbortController?.abort();
      connection.connectAbortController = undefined;
      if (connection.retryTimer) clearTimeout(connection.retryTimer);
      if (connection.receiptTimer) clearTimeout(connection.receiptTimer);
      connection.retryTimer = undefined;
      connection.receiptTimer = undefined;
      this.clearHeartbeat(connection);
      this.resolvePendingMessageSends(connection);
      connection.subscribers.clear();
      const socket = connection.socket;
      connection.socket = undefined;
      if (socket && socket.readyState < WebSocket.CLOSING) {
        connection.closeInitiator = 'account-deleted';
        socket.close(1000, 'Account deleted');
      }
    }
    this.connections.clear();
    this.presenceStates.clear();
    this.stopLifecycleListenersIfUnused();
  }

  async clearDeviceIdentity(): Promise<void> {
    realtimeDeviceIdPromise = undefined;
    if (Platform.OS === 'web') {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(realtimeDeviceIdKey);
      return;
    }
    await SecureStore.deleteItemAsync(realtimeDeviceIdKey);
  }

  subscribeInbox(
    userId: string,
    accessToken: string,
    onEvent: EventListener,
    onStatus?: StatusListener,
  ): () => void {
    if (isSessionTerminated()) return () => {};
    this.startLifecycleListeners();
    let connection = this.connections.get(userId);
    if (!connection) {
      connection = {
        userId,
        accessToken,
        deviceId: '',
        subscribers: new Set(),
        connecting: false,
        retryAttempt: 0,
        reconnectCount: 0,
        generation: 0,
        cursor: 0,
        status: 'offline',
        incoming: Promise.resolve(),
        lastPongAt: 0,
        pendingMessageSends: new Map(),
        pendingReceipts: new Map(),
      };
      this.connections.set(userId, connection);
    } else if (connection.accessToken !== accessToken) {
      connection.accessToken = accessToken;
    }
    const subscriber: Subscriber = {
      onEvent,
      onStatus: (status) => {
        try {
          onStatus?.(status);
        } catch (error) {
          console.error('Impossible de mettre à jour l’état de la connexion temps réel.', error);
        }
      },
    };
    connection.subscribers.add(subscriber);
    subscriber.onStatus?.(connection.status);
    for (const [presenceUserId, presence] of this.presenceStates) {
      void Promise.resolve(onEvent({
        type: 'presence',
        data: { userId: presenceUserId, ...presence },
      })).catch((error: unknown) => {
        console.error('Impossible de restaurer un état de présence mémorisé.', error);
      });
    }
    void this.connect(connection);

    return () => {
      connection?.subscribers.delete(subscriber);
      if (connection?.subscribers.size === 0) {
        this.disconnect(connection, 'last-subscriber');
        this.connections.delete(userId);
        this.stopLifecycleListenersIfUnused();
      }
    };
  }

  updateAccessToken(userId: string, accessToken: string): void {
    const connection = this.connections.get(userId);
    if (connection) connection.accessToken = accessToken;
  }

  sendTyping(userId: string, conversationId: string, isTyping: boolean): void {
    const connection = this.connections.get(userId);
    if (
      !connection ||
      connection.status !== 'connected' ||
      connection.socket?.readyState !== WebSocket.OPEN
    ) return;
    try {
      connection.socket.send(JSON.stringify({
        type: 'typing',
        isTyping,
        conversationId,
      }));
    } catch (error) {
      console.warn('Le signal de saisie n’a pas pu être envoyé.', error);
    }
  }

  sendReceipt(
    userId: string,
    conversationId: string,
    throughMessageId: string,
    throughSeq: number | undefined,
    status: 'delivered' | 'read',
    source: 'websocket' | 'resync' = 'websocket',
  ): boolean {
    const connection = this.connections.get(userId);
    if (
      !connection ||
      typeof throughSeq !== 'number' ||
      !Number.isSafeInteger(throughSeq) ||
      throughSeq < 1
    ) return false;
    this.queueReceipt(connection, {
      conversationId,
      throughMessageId,
      throughSeq,
      status,
      source,
    });
    return true;
  }

  sendMessage(
    userId: string,
    conversationId: string,
    clientMessageId: string,
    text: string,
    clientStartedAt?: number,
  ): Promise<ConversationMessage | null> {
    const connection = this.connections.get(userId);
    const socket = connection?.socket;
    if (
      !connection ||
      connection.status !== 'connected' ||
      socket?.readyState !== WebSocket.OPEN
    ) return Promise.resolve(null);

    const existing = connection.pendingMessageSends.get(clientMessageId);
    if (existing) return existing.promise;

    let resolvePending: PendingMessageSend['resolve'] = () => {};
    let rejectPending: PendingMessageSend['reject'] = () => {};
    const promise = new Promise<ConversationMessage | null>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    connection.pendingMessageSends.set(clientMessageId, {
      resolve: resolvePending,
      reject: rejectPending,
      promise,
      clientStartedAt,
    });
    const pending = connection.pendingMessageSends.get(clientMessageId);
    if (pending) {
      pending.timeout = setTimeout(() => {
        if (connection.pendingMessageSends.get(clientMessageId) !== pending) return;
        connection.pendingMessageSends.delete(clientMessageId);
        pending.resolve(null);
        if (connection.socket === socket && socket.readyState === WebSocket.OPEN) {
          connection.closeInitiator = 'message-ack-timeout';
          socket.close(4000, 'Message acknowledgement timeout');
        }
      }, messageAckTimeout);
    }
    try {
      socket.send(JSON.stringify({
        type: 'send_message',
        conversationId,
        clientMessageId,
        text,
      }));
      const clientSentAt = performance.now();
      const pending = connection.pendingMessageSends.get(clientMessageId);
      if (pending) {
        pending.clientSentAt = clientSentAt;
        if (clientStartedAt !== undefined) {
          console.info('message_send_client_timing', {
            clientMessageId,
            t0: clientStartedAt,
            t1: clientSentAt,
            appToSocketMs: clientSentAt - clientStartedAt,
          });
        }
      }
    } catch (error) {
      const pending = connection.pendingMessageSends.get(clientMessageId);
      if (pending?.timeout) clearTimeout(pending.timeout);
      connection.pendingMessageSends.delete(clientMessageId);
      resolvePending(null);
      console.warn('Le message temps réel n’a pas pu être émis ; le repli HTTP sera utilisé.', error);
    }
    return promise;
  }

  private startLifecycleListeners(): void {
    if (this.lifecycleStarted) return;
    this.lifecycleStarted = true;
    this.appIsActive = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
    void Network.getNetworkStateAsync().then((state) => {
      this.setNetworkAvailable(state.isConnected === true && state.isInternetReachable !== false);
    }).catch((error: unknown) => {
      console.warn('Impossible de vérifier l’état du réseau temps réel.', error);
    });
    this.networkSubscription = Network.addNetworkStateListener((state) => {
      this.setNetworkAvailable(state.isConnected === true && state.isInternetReachable !== false);
    });
    this.appStateSubscription = AppState.addEventListener('change', (state) => {
      this.setAppActive(state === 'active');
    });
    if (Platform.OS === 'web' && typeof document !== 'undefined' && typeof window !== 'undefined') {
      this.visibilityListener = () => this.setAppActive(document.visibilityState === 'visible');
      this.onlineListener = () => this.setNetworkAvailable(true);
      this.offlineListener = () => this.setNetworkAvailable(false);
      document.addEventListener('visibilitychange', this.visibilityListener);
      window.addEventListener('online', this.onlineListener);
      window.addEventListener('offline', this.offlineListener);
    }
  }

  private stopLifecycleListenersIfUnused(): void {
    if (this.connections.size > 0 || !this.lifecycleStarted) return;
    this.lifecycleStarted = false;
    this.networkSubscription?.remove();
    this.networkSubscription = undefined;
    this.appStateSubscription?.remove();
    this.appStateSubscription = undefined;
    if (Platform.OS === 'web' && typeof document !== 'undefined' && typeof window !== 'undefined') {
      if (this.visibilityListener) document.removeEventListener('visibilitychange', this.visibilityListener);
      if (this.onlineListener) window.removeEventListener('online', this.onlineListener);
      if (this.offlineListener) window.removeEventListener('offline', this.offlineListener);
    }
    this.visibilityListener = undefined;
    this.onlineListener = undefined;
    this.offlineListener = undefined;
  }

  private setNetworkAvailable(available: boolean): void {
    if (this.networkAvailable === available) return;
    this.networkAvailable = available;
    for (const connection of this.connections.values()) {
      if (available) this.resumeConnection(connection);
      else {
        this.clearHeartbeat(connection);
        if (!connection.socket) {
          connection.generation += 1;
          connection.connectAbortController?.abort();
        }
        this.notifyStatus(connection, 'offline');
      }
    }
  }

  private setAppActive(active: boolean): void {
    if (this.appIsActive === active) return;
    this.appIsActive = active;
    for (const connection of this.connections.values()) {
      if (active) this.resumeConnection(connection);
      else {
        this.clearHeartbeat(connection);
        if (!connection.socket) {
          connection.generation += 1;
          connection.connectAbortController?.abort();
        }
        this.notifyStatus(connection, 'offline');
      }
    }
  }

  private async connect(connection: InboxConnection): Promise<void> {
    if (
      !connection.subscribers.size ||
      !this.networkAvailable ||
      !this.appIsActive ||
      connection.socket ||
      connection.connecting ||
      connection.retryTimer
    ) return;

    connection.connecting = true;
    const generation = ++connection.generation;
    const controller = new AbortController();
    connection.connectAbortController = controller;
    this.notifyStatus(connection, 'connecting');
    try {
      connection.cursor = await getRealtimeCursor(connection.userId, 'inbox');
      if (!this.isConnectionAttemptCurrent(connection, generation, controller)) return;
      if (!connection.deviceId) connection.deviceId = await getRealtimeDeviceId();
      if (!this.isConnectionAttemptCurrent(connection, generation, controller)) return;
      const socket = await openInboxSocket(
        connection.accessToken,
        connection.deviceId,
        controller.signal,
      );
      if (!this.isConnectionAttemptCurrent(connection, generation, controller)) {
        socket.close(1000, 'Realtime subscription ended');
        return;
      }
      connection.socket = socket;
      connection.connectionId = Crypto.randomUUID();
      socket.onopen = () => {
        if (connection.socket !== socket) return;
        connection.connectedAt = Date.now();
        connection.closeInitiator = undefined;
        connection.lastPongAt = Date.now();
        try {
          socket.send(JSON.stringify({
            type: 'hello',
            protocolVersion: 2,
            deviceId: connection.deviceId,
            connectionId: connection.connectionId,
            lastCursor: connection.cursor,
          }));
          this.scheduleHeartbeat(connection, socket);
        } catch (error) {
          console.error('Le handshake applicatif WebSocket a échoué.', error);
          connection.closeInitiator = 'client-handshake-error';
          socket.close(1011, 'Realtime hello failed');
        }
      };
      socket.onmessage = (message) => {
        if (connection.socket !== socket) return;
        if (message.data === 'pong') {
          connection.lastPongAt = Date.now();
          if (connection.status !== 'connected') {
            connection.retryAttempt = 0;
            this.notifyStatus(connection, 'connected');
            this.flushPendingReceipts(connection);
          }
          return;
        }
        let isMessageAck = false;
        if (typeof message.data === 'string') {
          try {
            const payload: unknown = JSON.parse(message.data);
            isMessageAck = typeof payload === 'object'
              && payload !== null
              && 'type' in payload
              && payload.type === 'message_ack';
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        if (isMessageAck) {
          void this.handleMessage(connection, socket, String(message.data)).catch((error: unknown) => {
            console.error('Impossible de traiter l’accusé WebSocket du message.', error);
          });
          return;
        }
        connection.incoming = connection.incoming
          .then(() => this.handleMessage(connection, socket, String(message.data)))
          .catch(async (error: unknown) => {
            console.error('Impossible de traiter un événement temps réel.', error);
            try {
              await this.recoverFromSync(connection);
            } catch (syncError) {
              console.error('La reprise HTTP après un événement temps réel invalide a échoué.', syncError);
            }
          });
      };
      socket.onerror = () => {
        if (connection.socket === socket) this.notifyStatus(connection, 'offline');
      };
      socket.onclose = (event) => {
        if (connection.socket !== socket) return;
        const closedAt = Date.now();
        if (![1000, 1001, 4001, 4002, 4003, 4004].includes(event.code)) {
          console.warn('La connexion temps réel a été fermée de façon inattendue.', {
            connectionId: connection.connectionId,
            code: event.code,
            reason: event.reason,
            wasClean: event.wasClean,
            initiatedBy: connection.closeInitiator ?? (event.wasClean ? 'peer' : 'transport'),
            lifetimeMs: connection.connectedAt ? closedAt - connection.connectedAt : undefined,
            reconnectCount: connection.reconnectCount,
          });
        }
        connection.socket = undefined;
        connection.connectionId = undefined;
        connection.connectedAt = undefined;
        connection.closeInitiator = undefined;
        this.clearHeartbeat(connection);
        this.resolvePendingMessageSends(connection);
        if (event.code === 4004) {
          useSessionLifecycleStore.getState().reportRemoteAccountDeletion();
          return;
        }
        this.notifyStatus(connection, 'offline');
        this.scheduleReconnect(connection);
      };
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error('Impossible d’ouvrir le flux temps réel.', error);
        if (generation === connection.generation) this.scheduleReconnect(connection);
      }
    } finally {
      connection.connecting = false;
      if (connection.connectAbortController === controller) {
        connection.connectAbortController = undefined;
      }
      if (
        generation !== connection.generation &&
        connection.subscribers.size &&
        this.networkAvailable &&
        this.appIsActive &&
        !connection.socket
      ) {
        void this.connect(connection);
      }
    }
  }

  private isConnectionAttemptCurrent(
    connection: InboxConnection,
    generation: number,
    controller: AbortController,
  ): boolean {
    return generation === connection.generation
      && !controller.signal.aborted
      && connection.subscribers.size > 0
      && this.networkAvailable
      && this.appIsActive;
  }

  private async handleMessage(
    connection: InboxConnection,
    socket: WebSocket,
    raw: string,
  ): Promise<void> {
    if (socket.readyState !== WebSocket.OPEN) return;
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch (error) {
      if (error instanceof SyntaxError) {
        console.warn('Le serveur a envoyé un événement temps réel illisible.');
        return;
      }
      throw error;
    }
    const event = parseConversationSocketEvent(payload);
    if (!event) {
      const eventType = typeof payload === 'object'
        && payload !== null
        && 'type' in payload
        && typeof payload.type === 'string'
        ? payload.type
        : 'unknown';
      console.warn('Événement temps réel non reconnu; reprise de synchronisation demandée.', {
        eventType,
      });
      await this.recoverFromSync(connection);
      return;
    }

    if (event.type === 'ready') {
      if (event.data.serverTime !== undefined) updateServerClock(event.data.serverTime);
      connection.cursor = Math.max(connection.cursor, event.data.lastSequence);
      await advanceRealtimeCursor(connection.userId, 'inbox', connection.cursor);
      connection.retryAttempt = 0;
      this.notifyStatus(connection, 'connected');
      this.flushPendingReceipts(connection);
      return;
    }
    if (event.type === 'resync_required') {
      if (event.data.serverTime !== undefined) updateServerClock(event.data.serverTime);
      await this.recoverFromSync(connection);
      connection.cursor = Math.max(connection.cursor, event.data.lastSequence);
      await advanceRealtimeCursor(connection.userId, 'inbox', connection.cursor);
      this.notifyStatus(connection, 'connected');
      this.flushPendingReceipts(connection);
      return;
    }
    if (event.type === 'pong') {
      connection.lastPongAt = Date.now();
      if (connection.status !== 'connected') {
        connection.retryAttempt = 0;
        this.notifyStatus(connection, 'connected');
        this.flushPendingReceipts(connection);
      }
      return;
    }
    if (event.type === 'clock') {
      updateServerClock(event.data.serverTime);
      return;
    }
    if (event.type === 'message_ack') {
      const clientMessageId = event.data.clientMessageId ?? event.data.message.clientMessageId;
      if (clientMessageId) {
        const pending = connection.pendingMessageSends.get(clientMessageId);
        if (pending) {
          connection.pendingMessageSends.delete(clientMessageId);
          if (pending.timeout) clearTimeout(pending.timeout);
          if (pending.clientStartedAt !== undefined) {
            const receivedAt = performance.now();
            console.info('message_send_client_timing', {
              clientMessageId,
              t0: pending.clientStartedAt,
              t1: pending.clientSentAt,
              t4: receivedAt,
              serverReceivedAt: event.data.serverReceivedAt,
              serverAcknowledgedAt: event.data.acknowledgedAt,
              serverProcessingMs: event.data.acknowledgedAt - event.data.serverReceivedAt,
              clientRoundTripMs: pending.clientSentAt === undefined
                ? undefined
                : receivedAt - pending.clientSentAt,
            });
          }
          pending.resolve(event.data.message);
        }
      }
      await this.dispatchEvent(connection, event);
      return;
    }
    if (event.type === 'error') {
      const clientMessageId = event.data.clientMessageId;
      const pending = clientMessageId
        ? connection.pendingMessageSends.get(clientMessageId)
        : undefined;
      if (pending && clientMessageId) {
        connection.pendingMessageSends.delete(clientMessageId);
        if (pending.timeout) clearTimeout(pending.timeout);
        pending.reject(new Error(event.data.message));
      }
      await this.dispatchEvent(connection, event);
      return;
    }
    if (event.type === 'receipt_ack') {
      const statuses: Array<'delivered' | 'read'> = event.data.status === 'read'
        ? ['delivered', 'read']
        : ['delivered'];
      for (const status of statuses) {
        const key = `${event.data.conversationId}:${status}`;
        const pending = connection.pendingReceipts.get(key);
        if (pending && pending.throughSeq <= event.data.throughSeq) {
          connection.pendingReceipts.delete(key);
        }
      }
      if (!connection.pendingReceipts.size && connection.receiptTimer) {
        clearTimeout(connection.receiptTimer);
        connection.receiptTimer = undefined;
      }
      return;
    }

    if (event.sequence !== undefined) {
      if (event.sequence <= connection.cursor) {
        if (event.eventId) this.sendAck(socket, event.eventId, event.sequence);
        return;
      }
      if (event.sequence > connection.cursor + 1) {
        await this.recoverFromSync(connection);
      }
    }

    if (
      event.type === 'message' &&
      event.data.senderId !== connection.userId &&
      typeof event.data.seq === 'number' &&
      event.data.seq > 0
    ) {
      this.queueReceipt(connection, {
        conversationId: event.data.conversationId,
        throughMessageId: event.data.id,
        throughSeq: event.data.seq,
        status: 'delivered',
        source: 'websocket',
      });
    }

    if (
      event.type === 'message'
      || event.type === 'group_updated'
      || event.type === 'conversation_state_changed'
      || event.type === 'conversation_restored'
    ) {
      await applyRealtimeConversationEvent(event, connection.userId, connection.accessToken);
    }
    if (event.type === 'presence') {
      const previous = this.presenceStates.get(event.data.userId);
      this.presenceStates.set(event.data.userId, {
        online: event.data.online,
        lastSeenAt: event.data.lastSeenAt ?? previous?.lastSeenAt ?? null,
      });
    } else if (
      event.type === 'blocks_updated'
      && event.data.userId === connection.userId
      && event.data.action === 'blocked'
    ) {
      this.presenceStates.delete(event.data.blockedUserId);
    }
    if (event.type === 'story_feed_changed' || event.type === 'blocks_updated') {
      wakeSync();
    }
    await this.dispatchEvent(connection, event);
    if (event.sequence !== undefined) {
      connection.cursor = Math.max(connection.cursor, event.sequence);
      await advanceRealtimeCursor(connection.userId, 'inbox', connection.cursor);
      if (event.eventId) this.sendAck(socket, event.eventId, event.sequence);
    }
  }

  private async recoverFromSync(connection: InboxConnection): Promise<void> {
    let cursor = await getSyncCursor();
    let hasMore = true;
    while (hasMore) {
      const page = await syncApi.changes(connection.accessToken, cursor);
      for (const event of page.events) {
        if (
          event.entity === 'message' &&
          event.action === 'upsert' &&
          event.data.senderId !== connection.userId &&
          typeof event.data.seq === 'number' &&
          event.data.seq > 0
        ) {
          this.queueReceipt(connection, {
            conversationId: event.data.conversationId,
            throughMessageId: event.data.id,
            throughSeq: event.data.seq,
            status: 'delivered',
            source: 'resync',
          });
        }
      }
      await applySyncEvents(page.events);
      await advanceSyncCursor(page.nextCursor);
      cursor = page.nextCursor;
      hasMore = page.hasMore;
    }
  }

  private queueReceipt(connection: InboxConnection, receipt: PendingReceipt): void {
    const statuses: Array<'delivered' | 'read'> = receipt.status === 'read'
      ? ['delivered', 'read']
      : ['delivered'];
    for (const status of statuses) {
      const key = `${receipt.conversationId}:${status}`;
      const pending = connection.pendingReceipts.get(key);
      if (!pending || receipt.throughSeq >= pending.throughSeq) {
        connection.pendingReceipts.set(key, { ...receipt, status, lastSentAt: undefined });
      }
    }
    if (connection.receiptTimer) clearTimeout(connection.receiptTimer);
    connection.receiptTimer = setTimeout(() => {
      connection.receiptTimer = undefined;
      this.flushPendingReceipts(connection);
    }, 0);
  }

  private flushPendingReceipts(connection: InboxConnection): void {
    const socket = connection.socket;
    if (connection.receiptTimer) clearTimeout(connection.receiptTimer);
    connection.receiptTimer = undefined;
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      connection.status !== 'connected'
    ) return;
    for (const [key, receipt] of connection.pendingReceipts) {
      if (receipt.lastSentAt && Date.now() - receipt.lastSentAt < 5000) continue;
      try {
        socket.send(JSON.stringify({
          type: 'receipt',
          conversationId: receipt.conversationId,
          throughMessageId: receipt.throughMessageId,
          throughSeq: receipt.throughSeq,
          status: receipt.status,
          source: receipt.source,
        }));
        connection.pendingReceipts.set(key, { ...receipt, lastSentAt: Date.now() });
      } catch (error) {
        console.warn('Un accusé de réception n’a pas pu être envoyé ; il sera retenté à la reconnexion.', error);
        return;
      }
    }
    if (connection.pendingReceipts.size && !connection.receiptTimer) {
      connection.receiptTimer = setTimeout(() => {
        connection.receiptTimer = undefined;
        this.flushPendingReceipts(connection);
      }, 5000);
    }
  }

  private sendAck(socket: WebSocket, eventId: string, sequence: number): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify({
        type: 'ack',
        protocolVersion: 2,
        eventId,
        sequence,
      }));
    } catch (error) {
      console.warn('Un accusé de réception temps réel n’a pas pu être envoyé.', error);
    }
  }

  private scheduleHeartbeat(connection: InboxConnection, socket: WebSocket): void {
    this.clearHeartbeat(connection);
    connection.heartbeatTimer = setTimeout(() => {
      if (connection.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - connection.lastPongAt > heartbeatTimeout) {
        connection.closeInitiator = 'heartbeat-timeout';
        socket.close(4000, 'Heartbeat timeout');
        return;
      }
      try {
        socket.send('ping');
      } catch (error) {
        console.warn('Le ping temps réel n’a pas pu être envoyé.', error);
        connection.closeInitiator = 'heartbeat-send-error';
        socket.close(1011, 'Heartbeat send failed');
        return;
      }
      this.scheduleHeartbeat(connection, socket);
    }, heartbeatInterval);
  }

  private clearHeartbeat(connection: InboxConnection): void {
    if (connection.heartbeatTimer) clearTimeout(connection.heartbeatTimer);
    connection.heartbeatTimer = undefined;
  }

  private scheduleReconnect(connection: InboxConnection): void {
    if (!connection.subscribers.size || !this.networkAvailable || !this.appIsActive) return;
    if (connection.retryTimer) clearTimeout(connection.retryTimer);
    const cap = Math.min(1000 * 2 ** connection.retryAttempt, maximumReconnectDelay);
    const delay = Math.floor(cap * (0.5 + Math.random() * 0.5));
    connection.retryAttempt += 1;
    connection.reconnectCount += 1;
    connection.retryTimer = setTimeout(() => {
      connection.retryTimer = undefined;
      void this.connect(connection);
    }, delay);
  }

  private disconnect(connection: InboxConnection, initiatedBy: string): void {
    connection.generation += 1;
    connection.connectAbortController?.abort();
    connection.connectAbortController = undefined;
    if (connection.retryTimer) clearTimeout(connection.retryTimer);
    connection.retryTimer = undefined;
    if (connection.receiptTimer) clearTimeout(connection.receiptTimer);
    connection.receiptTimer = undefined;
    for (const [key, receipt] of connection.pendingReceipts) {
      connection.pendingReceipts.set(key, { ...receipt, lastSentAt: undefined });
    }
    this.clearHeartbeat(connection);
    this.resolvePendingMessageSends(connection);
    const socket = connection.socket;
    if (socket && socket.readyState < WebSocket.CLOSING) {
      connection.closeInitiator = initiatedBy;
      socket.close(1000, 'Realtime subscription ended');
    }
  }

  private resolvePendingMessageSends(connection: InboxConnection): void {
    for (const [clientMessageId, pending] of connection.pendingMessageSends) {
      if (pending.timeout) clearTimeout(pending.timeout);
      pending.resolve(null);
      connection.pendingMessageSends.delete(clientMessageId);
    }
  }

  private async dispatchEvent(
    connection: InboxConnection,
    event: ConversationSocketEvent,
  ): Promise<void> {
    await Promise.all([...connection.subscribers].map(async ({ onEvent }) => {
      try {
        await onEvent(event);
      } catch (error) {
        console.error('Un abonné temps réel n’a pas pu traiter un événement.', error);
      }
    }));
  }

  private resumeConnection(connection: InboxConnection): void {
    if (!connection.subscribers.size || !this.networkAvailable || !this.appIsActive) return;
    const socket = connection.socket;
    if (!socket) {
      void this.connect(connection);
      return;
    }
    if (socket.readyState !== WebSocket.OPEN) return;
    if (Date.now() - connection.lastPongAt > heartbeatTimeout) {
      connection.closeInitiator = 'resume-heartbeat-timeout';
      socket.close(4000, 'Heartbeat timeout after resume');
      return;
    }
    try {
      socket.send('ping');
      this.scheduleHeartbeat(connection, socket);
    } catch (error) {
      console.warn('Le ping de reprise temps réel a échoué.', error);
      connection.closeInitiator = 'resume-ping-error';
      socket.close(1011, 'Heartbeat resume failed');
    }
  }

  private notifyStatus(connection: InboxConnection, status: RealtimeConnectionStatus): void {
    if (connection.status === status) return;
    connection.status = status;
    for (const subscriber of connection.subscribers) {
      try {
        subscriber.onStatus?.(status);
      } catch (error) {
        console.error('Un abonné temps réel n’a pas pu recevoir l’état de connexion.', error);
      }
    }
  }
}

export const realtimeSocketManager = new RealtimeSocketManager();

registerRealtimeMessageSender((userId, conversationId, clientMessageId, text) =>
  realtimeSocketManager.sendMessage(userId, conversationId, clientMessageId, text),
);
