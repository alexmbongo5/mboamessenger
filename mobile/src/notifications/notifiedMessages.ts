import { claimNotifiedMessage } from '../data/localDatabase';

export function claimMessageNotification(messageId: string): Promise<boolean> {
  return claimNotifiedMessage(messageId);
}
