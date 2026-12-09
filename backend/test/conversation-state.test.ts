import { describe, expect, it } from 'vitest';
import {
  advanceClearedBeforeSeq,
  canPinConversation,
  isMuteActive,
  MAX_PINNED_CONVERSATIONS,
} from '../src/lib/conversation-state';

describe('conversation state rules', () => {
  it('allows at most three active pins and keeps an existing pin idempotent', () => {
    expect(MAX_PINNED_CONVERSATIONS).toBe(3);
    expect(canPinConversation(2, false, false, false)).toBe(true);
    expect(canPinConversation(3, false, false, false)).toBe(false);
    expect(canPinConversation(3, true, false, false)).toBe(true);
    expect(canPinConversation(0, false, true, false)).toBe(false);
    expect(canPinConversation(0, false, false, true)).toBe(false);
  });

  it('treats permanent and unexpired mutes as active and expires at the deadline', () => {
    expect(isMuteActive(0, 100)).toBe(true);
    expect(isMuteActive(101, 100)).toBe(true);
    expect(isMuteActive(100, 100)).toBe(false);
    expect(isMuteActive(null, 100)).toBe(false);
  });

  it('never moves the personal deletion cursor backwards and includes the latest server sequence', () => {
    expect(advanceClearedBeforeSeq(9, 4, 12)).toBe(12);
    expect(advanceClearedBeforeSeq(12, 10, 8)).toBe(12);
    expect(advanceClearedBeforeSeq(0, undefined, 5)).toBe(5);
  });
});
