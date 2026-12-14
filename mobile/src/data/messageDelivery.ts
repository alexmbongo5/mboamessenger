import type { ConversationMessage } from '../api/client';

export function getInitialOutgoingStatus(
  realtimeEligible: boolean,
  isRetry: boolean,
): ConversationMessage['status'] {
  return realtimeEligible && !isRetry ? 'sent' : 'sending';
}

export function getQueuedMessageStatus(
  current: ConversationMessage['status'],
  requested: 'sending' | 'failed',
): ConversationMessage['status'] {
  if (requested === 'sending' && ['sent', 'delivered', 'read'].includes(current)) {
    return current;
  }
  return requested;
}
