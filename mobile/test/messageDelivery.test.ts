import { describe, expect, it } from 'vitest';
import {
  getInitialOutgoingStatus,
  getQueuedMessageStatus,
} from '../src/data/messageDelivery';

describe('outgoing message delivery status', () => {
  it('shows the first check immediately for a new realtime text message', () => {
    expect(getInitialOutgoingStatus(true, false)).toBe('sent');
  });

  it('keeps retries and non-realtime sends pending', () => {
    expect(getInitialOutgoingStatus(true, true)).toBe('sending');
    expect(getInitialOutgoingStatus(false, false)).toBe('sending');
  });

  it('does not downgrade an optimistic sent check while the outbox is active', () => {
    expect(getQueuedMessageStatus('sent', 'sending')).toBe('sent');
    expect(getQueuedMessageStatus('delivered', 'sending')).toBe('delivered');
    expect(getQueuedMessageStatus('read', 'sending')).toBe('read');
    expect(getQueuedMessageStatus('sending', 'failed')).toBe('failed');
  });
});
