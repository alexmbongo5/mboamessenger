import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openInboxSocket: vi.fn(),
  advanceRealtimeCursor: vi.fn(),
  advanceSyncCursor: vi.fn(),
  applyRealtimeConversationEvent: vi.fn(),
  applySyncEvents: vi.fn(),
  getRealtimeCursor: vi.fn(),
  getSyncCursor: vi.fn(),
}));

vi.mock('expo-network', () => ({
  getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
  addNetworkStateListener: () => ({ remove: vi.fn() }),
}));
vi.mock('expo-crypto', () => ({
  randomUUID: () => '00000000-0000-4000-8000-000000000001',
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: async () => '00000000-0000-4000-8000-000000000002',
  setItemAsync: vi.fn(),
}));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: vi.fn() }),
  },
  Platform: { OS: 'ios' },
}));
vi.mock('../src/api/client', () => ({
  openInboxSocket: mocks.openInboxSocket,
  parseConversationSocketEvent: (value: unknown) => {
    if (typeof value !== 'object' || value === null || !('type' in value)) return null;
    return value;
  },
  syncApi: { changes: vi.fn() },
}));
vi.mock('../src/data/localDatabase', () => ({
  advanceRealtimeCursor: mocks.advanceRealtimeCursor,
  advanceSyncCursor: mocks.advanceSyncCursor,
  applyRealtimeConversationEvent: mocks.applyRealtimeConversationEvent,
  applySyncEvents: mocks.applySyncEvents,
  getRealtimeCursor: mocks.getRealtimeCursor,
  getSyncCursor: mocks.getSyncCursor,
}));
vi.mock('../src/data/syncService', () => ({
  registerRealtimeMessageSender: vi.fn(),
  wakeSync: vi.fn(),
}));
vi.mock('../src/lib/dateTime', () => ({
  updateServerClock: vi.fn(),
}));

import { realtimeSocketManager } from '../src/realtime/socketManager';

type MockMessageEvent = { data: string };
type MockCloseEvent = { code: number; reason: string; wasClean: boolean };

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MockMessageEvent) => void) | null = null;
  onclose: ((event: MockCloseEvent) => void) | null = null;
  readonly sent: string[] = [];

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({} as Event);
  }

  send(raw: string): void {
    this.sent.push(raw);
    if (raw === 'ping') {
      queueMicrotask(() => this.receive('pong'));
      return;
    }

    const frame = JSON.parse(raw) as { type?: string; clientMessageId?: string };
    if (frame.type !== 'send_message' || !frame.clientMessageId) return;
    queueMicrotask(() => this.receive(JSON.stringify({
      type: 'message_ack',
      data: {
        clientMessageId: frame.clientMessageId,
        message: { id: frame.clientMessageId, clientMessageId: frame.clientMessageId },
        serverReceivedAt: Date.now(),
        acknowledgedAt: Date.now(),
        timings: { validationMs: 0, writeMs: 0, recordReadMs: 0 },
      },
    })));
  }

  close(code = 1000, reason = ''): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason, wasClean: true });
  }

  receive(data: string): void {
    this.onmessage?.({ data });
  }
}

describe('app-wide realtime socket ownership', () => {
  let sockets: MockWebSocket[];
  let unsubscribeFirst: (() => void) | undefined;
  let unsubscribeSecond: (() => void) | undefined;

  beforeEach(() => {
    sockets = [];
    mocks.openInboxSocket.mockReset().mockImplementation(async () => {
      const socket = new MockWebSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    mocks.getRealtimeCursor.mockReset().mockResolvedValue(0);
    mocks.advanceRealtimeCursor.mockReset().mockResolvedValue(undefined);
    mocks.applyRealtimeConversationEvent.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    unsubscribeFirst?.();
    unsubscribeSecond?.();
    unsubscribeFirst = undefined;
    unsubscribeSecond = undefined;
    vi.unstubAllGlobals();
  });

  it('uses one handshake and one socket for 50 messages across multiple subscribers', async () => {
    let firstStatus = 'offline';
    unsubscribeFirst = realtimeSocketManager.subscribeInbox(
      'socket-test-user',
      'test-access-token',
      () => {},
      (status) => {
        firstStatus = status;
      },
    );
    unsubscribeSecond = realtimeSocketManager.subscribeInbox(
      'socket-test-user',
      'test-access-token',
      () => {},
    );

    await vi.waitFor(() => expect(mocks.openInboxSocket).toHaveBeenCalledTimes(1));
    expect(sockets).toHaveLength(1);
    const socket = sockets[0];
    socket.open();
    socket.receive(JSON.stringify({
      type: 'ready',
      data: { protocolVersion: 2, lastSequence: 0, serverTime: Date.now() },
    }));
    await vi.waitFor(() => expect(firstStatus).toBe('connected'));

    const results = await Promise.all(Array.from({ length: 50 }, (_, index) =>
      realtimeSocketManager.sendMessage(
        'socket-test-user',
        'conversation-1',
        `message-${index}`,
        `message ${index}`,
      ),
    ));

    expect(results).toHaveLength(50);
    expect(results.every(Boolean)).toBe(true);
    expect(mocks.openInboxSocket).toHaveBeenCalledTimes(1);
    expect(socket.sent.filter((raw) => JSON.parse(raw).type === 'send_message')).toHaveLength(50);

    unsubscribeFirst();
    unsubscribeFirst = undefined;
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    expect(mocks.openInboxSocket).toHaveBeenCalledTimes(1);
  });

  it('handles a message acknowledgement ahead of a slow unrelated event', async () => {
    let releaseSlowEvent: (() => void) | undefined;
    let slowEventStarted: (() => void) | undefined;
    const slowEvent = new Promise<void>((resolve) => {
      releaseSlowEvent = resolve;
    });
    const started = new Promise<void>((resolve) => {
      slowEventStarted = resolve;
    });
    let connected = false;
    unsubscribeFirst = realtimeSocketManager.subscribeInbox(
      'ack-fast-path-user',
      'test-access-token',
      async (event) => {
        if (event.type !== 'typing') return;
        slowEventStarted?.();
        await slowEvent;
      },
      (status) => {
        connected = status === 'connected';
      },
    );

    await vi.waitFor(() => expect(mocks.openInboxSocket).toHaveBeenCalledTimes(1));
    const socket = sockets[0];
    socket.open();
    socket.receive(JSON.stringify({
      type: 'ready',
      data: { protocolVersion: 2, lastSequence: 0, serverTime: Date.now() },
    }));
    await vi.waitFor(() => expect(connected).toBe(true));

    socket.receive(JSON.stringify({
      type: 'typing',
      data: { userId: 'other-user', isTyping: true, conversationId: 'conversation-1' },
    }));
    await started;
    const acknowledgement = realtimeSocketManager.sendMessage(
      'ack-fast-path-user',
      'conversation-1',
      '00000000-0000-4000-8000-000000000003',
      'fast acknowledgement',
    );

    await expect(acknowledgement).resolves.toBeTruthy();
    releaseSlowEvent?.();
  });
});
