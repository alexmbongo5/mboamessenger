export type ApiErrorCategory = 'network' | 'expected' | 'unexpected';

const networkErrorCodes = new Set([
  'NETWORK_ERROR',
  'OFFLINE',
  'REQUEST_ABORTED',
  'REQUEST_TIMEOUT',
]);

const expectedHttpStatuses = new Set([400, 401, 403, 404, 409, 429]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function classifyApiError(error: unknown): ApiErrorCategory {
  if (!isRecord(error)) return 'unexpected';

  const code = typeof error.code === 'string' ? error.code : '';
  const status = typeof error.status === 'number' ? error.status : undefined;
  const name = typeof error.name === 'string' ? error.name : '';
  const message = typeof error.message === 'string' ? error.message : '';

  if (
    networkErrorCodes.has(code)
    || name === 'AbortError'
    || status === 0
    || status === 408
    || (error instanceof TypeError && /network|fetch|connection|load failed/i.test(message))
  ) {
    return 'network';
  }
  if (status !== undefined) {
    if (expectedHttpStatuses.has(status) || (status >= 400 && status < 500)) return 'expected';
    if (status >= 500) return 'unexpected';
  }
  if (code) return 'expected';
  return 'unexpected';
}

export function isGroupCreationDisabled(isOnline: boolean | null, isCreating: boolean): boolean {
  return isOnline !== true || isCreating;
}
