import { describe, expect, it } from 'vitest';
import {
  classifyApiError,
  isGroupCreationDisabled,
} from '../../mobile/src/api/errorClassification';

describe('mobile API error classification', () => {
  it('classifies offline, aborted, and timed-out requests as network failures', () => {
    expect(classifyApiError({ code: 'OFFLINE' })).toBe('network');
    expect(classifyApiError({ code: 'NETWORK_ERROR' })).toBe('network');
    expect(classifyApiError({ code: 'REQUEST_TIMEOUT', status: 408 })).toBe('network');
    expect(classifyApiError(new DOMException('Aborted', 'AbortError'))).toBe('network');
  });

  it('keeps actionable client and server errors distinct from unexpected failures', () => {
    for (const status of [400, 401, 403, 404, 409, 429]) {
      expect(classifyApiError({ status })).toBe('expected');
    }
    expect(classifyApiError({ status: 500, code: 'DATABASE_ERROR' })).toBe('unexpected');
    expect(classifyApiError(new Error('Unexpected programming failure'))).toBe('unexpected');
  });
});

describe('group creation control state', () => {
  it('disables group creation unless online and idle', () => {
    expect(isGroupCreationDisabled(null, false)).toBe(true);
    expect(isGroupCreationDisabled(false, false)).toBe(true);
    expect(isGroupCreationDisabled(true, true)).toBe(true);
    expect(isGroupCreationDisabled(true, false)).toBe(false);
  });
});
