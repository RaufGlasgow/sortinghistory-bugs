import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import worker from '../../index';

// PIPE-SEMI-AUTO-BUG-FIX-001 AC6.2: cloud dispatchAnalysis is retired.
// Intake creates the GitHub issue, uploads any screenshot, and emails the owner
// without dispatching to sortinghistory-bugs/dispatches.
describe('POST /api/bug intake after AC6.2 dispatch retirement', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let waitUntilPromises: Promise<unknown>[];

  beforeEach(() => {
    waitUntilPromises = [];
    fetchMock = vi.fn(async (url: string) => {
      if (url === 'https://api.github.com/repos/owner/private/issues') {
        return new Response(
          JSON.stringify({ number: 777, html_url: 'https://github.com/owner/private/issues/777' }),
          { status: 201 },
        );
      }
      if (url === 'https://api.resend.com/emails') {
        return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
      }
      return new Response('unexpected url: ' + url, { status: 500 });
    });
    (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates issue, uploads screenshot, emails owner, and never calls /dispatches', async () => {
    const r2Put = vi.fn(async () => {});
    const kvPut = vi.fn(async () => {});
    const env = {
      GITHUB_TOKEN: 'ghp_test',
      GITHUB_REPO: 'owner/private',
      BUGS_REPO_PAT: 'ghp_bugs',
      BUGS_REPO: 'owner/bugs',
      WEBHOOK_SECRET: 'whsec_test',
      RESEND_API_KEY: 're_test',
      OWNER_EMAIL: 'owner@example.com',
      SCREENSHOTS_BUCKET: { put: r2Put } as unknown as R2Bucket,
      PIPELINE_KV: {
        get: vi.fn(async () => null),
        put: kvPut,
        delete: vi.fn(async () => {}),
        list: vi.fn(async () => ({ keys: [], list_complete: true, cacheStatus: null })),
        getWithMetadata: vi.fn(async () => ({ value: null, metadata: null, cacheStatus: null })),
      } as unknown as KVNamespace,
    };
    const ctx = {
      waitUntil: vi.fn((p: Promise<unknown>) => { waitUntilPromises.push(p); }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const req = new Request('https://sortinghistory.com/api/bug', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        description: 'Timeline card date is wrong in test report',
        screenshot: btoa('fake-png-bytes'),
      }),
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, env as any, ctx);
    await Promise.all(waitUntilPromises);

    expect(resp.status).toBe(201);
    expect(r2Put).toHaveBeenCalledTimes(1);

    const calledUrls = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(calledUrls).toContain('https://api.github.com/repos/owner/private/issues');
    expect(calledUrls).toContain('https://api.resend.com/emails');
    expect(calledUrls.some((u) => u.includes('/dispatches'))).toBe(false);
    expect(calledUrls.some((u) => u.endsWith('/labels'))).toBe(false);
  });
});
