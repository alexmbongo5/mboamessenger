import type { WorkerBindings } from '../env';

export type DiagnosticAction = 'story-publish' | 'profile-update' | 'profile-avatar';

export function logActionDiagnostic(
  env: Pick<WorkerBindings, 'APP_ENV'>,
  requestId: string | undefined,
  action: DiagnosticAction,
  stage: string,
  details: Record<string, string | number | boolean | undefined> = {},
): void {
  if (env.APP_ENV !== 'development') return;
  console.info('[action-diagnostic]', {
    requestId,
    action,
    stage,
    at: new Date().toISOString(),
    ...details,
  });
}
