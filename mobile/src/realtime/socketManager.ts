import * as Network from 'expo-network';
import { AppState, Platform } from 'react-native';
import {
  createRealtimeDeviceId,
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

type ConnectionStatus = 'connecting' | 'connected' | 'offline';
type EventListener = (event: ConversationSocketEvent) => void | Promise<void>;
type StatusListener = (status: ConnectionStatus) => void;

type Subscriber = {
  onEvent: EventListener;
  onStatus?: StatusListener;
};

type PendingMessageSend = {
  resolve: (message: ConversationMessage | null) => void;
  timer: ReturnType<typeof setTimeout>;
  sentAt: number;
};

type PendingReceipt = {
  conversationId: string;
  throughMessageId: string;
  throughSeq: number;
  status: 'delivered' | 'read';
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
  subscribers: Set<Subscriber>;
  socket?: WebSocket;
  retryTimer?: ReturnType<typeof setTimeout>;
  heartbeatTimer?: ReturnType<typeof setTimeout>;
  retryAttempt: number;
  generation: number;
  cursor: number;
  status: ConnectionStatus;
  incoming: Promise<void>;
  lastPongAt: number;
  pendingMessageSends: Map<string, PendingMessageSend>;
  pendingReceipts: Map<string, PendingReceipt>;
  receiptTimer?: ReturnType<typeof setTimeout>;
};

const maximumReconnectDelay = 15_000;
const heartbeatInterval = 30_000;
const heartbeatTimeout = 65_000;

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

  subscribeInbox(
    userId: string,
    accessToken: string,
    onEvent: EventListener,
    onStatus?: StatusListener,
  ): () => void {
    this.startLifecycleListeners();
    let connection = this.connections.get(userId);
    if (!connection) {
      connection = {
        userId,
        accessToken,
        deviceId: createRealtimeDeviceId(),
        subscribers: new Set(),
        retryAttempt: 0,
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
      this.disconnect(connection, false);
    }
    const subscriber = { onEvent, onStatus };
    connection.subscribers.add(subscriber);
    onStatus?.(connection.status);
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
        this.disconnect(connection, true);
        this.connections.delete(userId);
        this.stopLifecycleListenersIfUnused();
      }
    };
  }

  sendTyping(userId: string, conversationId: string, isTyping: boolean): void {
    const connection = this.connections.get(userId);
    if (
      !connection ||
      connection.status !== 'connected' ||
      connection.socket?.readyState !== WebSocket.OPEN
    ) return;
    connection.socket.send(JSON.stringify({
      type: 'typing',
      isTyping,
      conversationId,
    }));
  }

  sendReceipt(
    userId: string,
    conversationId: string,
    throughMessageId: string,
    throughSeq: number | undefined,
    status: 'delivered' | 'read',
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
    });
    return true;
  }

  sendMessage(
    userId: string,
    conversationId: string,
    clientMessageId: string,
    text: string,
  ): Promise<ConversationMessage | null> {
    const connection = this.connections.get(userId);
    const socket = connection?.socket;
    if (
      !connection ||
      connection.status !== 'connected' ||
      socket?.readyState !== WebSocket.OPEN
    ) return Promise.resolve(null);

    const existing = connection.pendingMessageSends.get(clientMessageId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.resolve(null);
    }

    return new Promise((resolve) => {
      const sentAt = performance.now();
      const timer = setTimeout(() => {
        connection.pendingMessageSends.delete(clientMessageId);
        resolve(null);
      }, 800);
      connection.pendingMessageSends.set(clientMessageId, { resolve, timer, sentAt });
      try {
        socket.send(JSON.stringify({
          type: 'send_message',
          conversationId,
          clientMessageId,
          text,
        }));
      } catch (error) {
        clearTimeout(timer);
        connection.pendingMessageSends.delete(clientMessageId);
        resolve(null);
        console.warn('Le message temps réel n’a pas pu être émis ; le repli HTTP sera utilisé.', error);
      }
    });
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
      if (available) void this.connect(connection);
      else {
        this.notifyStatus(connection, 'offline');
        this.disconnect(connection, false);
      }
    }
  }

  private setAppActive(active: boolean): void {
    if (this.appIsActive === active) return;
    this.appIsActive = active;
    for (const connection of this.connections.values()) {
      if (active) void this.connect(connection);
      else {
        this.notifyStatus(connection, 'offline');
        this.disconnect(connection, false);
      }
    }
  }

  private async connect(connection: InboxConnection): Promise<void> {
    if (
      !connection.subscribers.size ||
      !this.networkAvailable ||
      !this.appIsActive ||
      connection.socket ||
      connection.retryTimer
    ) return;

    const generation = ++connection.generation;
    this.notifyStatus(connection, 'connecting');
    try {
      connection.cursor = await getRealtimeCursor(connection.userId, 'inbox');
      const socket = await openInboxSocket(connection.accessToken, connection.deviceId);
      if (generation !== connection.generation || !connection.subscribers.size) {
        socket.close(1000, 'Realtime subscription ended');
        return;
      }
      connection.socket = socket;
      socket.onopen = () => {
        if (connection.socket !== socket) return;
        connection.lastPongAt = Date.now();
        socket.send(JSON.stringify({
          type: 'hello',
          protocolVersion: 2,
          deviceId: connection.deviceId,
          lastCursor: connection.cursor,
        }));
        this.scheduleHeartbeat(connection, socket);
      };
      socket.onmessage = (message) => {
        if (connection.socket !== socket) return;
        if (message.data === 'pong') {
          connection.lastPongAt = Date.now();
          return;
        }
        connection.incoming = connection.incoming
          .then(() => this.handleMessage(connection, socket, String(message.data)))
          .catch((error: unknown) => {
            console.error('Impossible de traiter un événement temps réel.', error);
            socket.close(1011, 'Realtime event processing failed');
          });
      };
      socket.onerror = () => {
        if (connection.socket === socket) this.notifyStatus(connection, 'offline');
      };
      socket.onclose = () => {
        if (connection.socket !== socket) return;
        connection.socket = undefined;
        this.clearHeartbeat(connection);
        this.notifyStatus(connection, 'offline');
        this.scheduleReconnect(connection);
      };
    } catch (error) {
      console.error('Impossible d’ouvrir le flux temps réel.', error);
      if (generation === connection.generation) this.scheduleReconnect(connection);
    }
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
      throw new Error('Le serveur a envoyé un événement temps réel au format inattendu.');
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
      return;
    }
    if (event.type === 'clock') {
      updateServerClock(event.data.serverTime);
      return;
    }
    if (event.type === 'message_ack') {
      const pending = connection.pendingMessageSends.get(event.data.clientMessageId);
      if (pending) {
        clearTimeout(pending.timer);
        connection.pendingMessageSends.delete(event.data.clientMessageId);
        console.info('message_send_client_timing', {
          clientMessageId: event.data.clientMessageId,
          websocketRoundTripMs: Math.round(performance.now() - pending.sentAt),
          serverReceivedAt: event.data.serverReceivedAt,
          acknowledgedAt: event.data.acknowledgedAt,
          serverTimings: event.data.timings,
        });
        pending.resolve(event.data.message);
      }
      await Promise.all([...connection.subscribers].map(({ onEvent }) => onEvent(event)));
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
      event.type === 'message'
      || event.type === 'group_updated'
      || event.type === 'conversation_state_changed'
      || event.type === 'conversation_restored'
    ) {
      await applyRealtimeConversationEvent(event, connection.userId, connection.accessToken);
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
      });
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
    await Promise.all([...connection.subscribers].map(({ onEvent }) => onEvent(event)));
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
    }, 150);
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
    socket.send(JSON.stringify({
      type: 'ack',
      protocolVersion: 2,
      eventId,
      sequence,
    }));
  }

  private scheduleHeartbeat(connection: InboxConnection, socket: WebSocket): void {
    this.clearHeartbeat(connection);
    connection.heartbeatTimer = setTimeout(() => {
      if (connection.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - connection.lastPongAt > heartbeatTimeout) {
        socket.close(4000, 'Heartbeat timeout');
        return;
      }
      socket.send('ping');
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
    connection.retryTimer = setTimeout(() => {
      connection.retryTimer = undefined;
      void this.connect(connection);
    }, delay);
  }

  private disconnect(connection: InboxConnection, dispose: boolean): void {
    connection.generation += 1;
    if (connection.retryTimer) clearTimeout(connection.retryTimer);
    connection.retryTimer = undefined;
    if (connection.receiptTimer) clearTimeout(connection.receiptTimer);
    connection.receiptTimer = undefined;
    for (const [key, receipt] of connection.pendingReceipts) {
      connection.pendingReceipts.set(key, { ...receipt, lastSentAt: undefined });
    }
    this.clearHeartbeat(connection);
    for (const [clientMessageId, pending] of connection.pendingMessageSends) {
      clearTimeout(pending.timer);
      pending.resolve(null);
      connection.pendingMessageSends.delete(clientMessageId);
    }
    const socket = connection.socket;
    connection.socket = undefined;
    if (socket && socket.readyState < WebSocket.CLOSING) {
      socket.close(1000, dispose ? 'Realtime subscription ended' : 'Realtime connection paused');
    }
  }

  private notifyStatus(connection: InboxConnection, status: ConnectionStatus): void {
    if (connection.status === status) return;
    connection.status = status;
    for (const subscriber of connection.subscribers) subscriber.onStatus?.(status);
  }
}

export const realtimeSocketManager = new RealtimeSocketManager();

registerRealtimeMessageSender((userId, conversationId, clientMessageId, text) =>
  realtimeSocketManager.sendMessage(userId, conversationId, clientMessageId, text),
);
