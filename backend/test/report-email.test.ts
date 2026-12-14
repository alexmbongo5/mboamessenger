import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliverReportEmail } from '../src/lib/email';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('report notification email', () => {
  it('escapes user content and emails only the administrator summary', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const delivered = await deliverReportEmail({
      APP_ENV: 'production',
      EMAIL_FROM: 'mboa <no-reply@mboamessenger.com>',
      RESEND_API_KEY: 'test-key',
    }, {
      kind: 'report',
      to: 'mboamessenger@gmail.com',
      reportId: '01234567-89ab-cdef-0123-456789abcdef',
      reporterUsername: '<script>attacker</script>',
      targetUsername: 'target-user',
      reason: '<img src=x onerror=alert(1)>',
      createdAt: '2026-12-14T18:00:00.000Z',
      commentSummary: '<b>unsafe comment</b>',
      actionUrl: 'https://mboamessenger.com/administration?reportId=01234567',
      language: 'fr',
    });

    expect(delivered).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, request] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect(new Headers(request.headers).get('Idempotency-Key')).toBe('report-01234567-89ab-cdef-0123-456789abcdef');
    const content = JSON.parse(String(request.body)) as { to: string[]; html: string; text: string };
    expect(content.to).toEqual(['mboamessenger@gmail.com']);
    expect(content.html).toContain('&lt;script&gt;attacker&lt;/script&gt;');
    expect(content.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(content.html).toContain('&lt;b&gt;unsafe comment&lt;/b&gt;');
    expect(content.html).not.toContain('<script>');
    expect(content.html).not.toContain('<img src=x');
    expect(content.text).toContain('@target-user');
    expect(content.text).not.toContain('@attacker@example.com');
  });
});
