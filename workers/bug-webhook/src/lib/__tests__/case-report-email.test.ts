import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSqliteD1 } from './sqlite-d1';
import worker from '../../index';
import {
  buildCaseReportEmail,
  validateCaseReport,
  CASE_REPORT_KV_TTL_SECONDS,
  CASE_REPORT_MAX_BODY_BYTES,
  type CaseReportPayload,
} from '../case-report-email';

const VALID_TOKEN = 'test-case-report-secret-token-2026';

function createMockKV(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    kv: {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      put: vi.fn(async (key: string, value: string, _opts?: KVNamespacePutOptions) => {
        store.set(key, value);
      }),
      delete: vi.fn(async (key: string) => {
        store.delete(key);
      }),
      list: vi.fn(async () => ({ keys: [], list_complete: true, cacheStatus: null })),
      getWithMetadata: vi.fn(async () => ({ value: null, metadata: null, cacheStatus: null })),
    } as unknown as KVNamespace,
  };
}

function createTestEnv(overrides: Record<string, unknown> = {}) {
  const { kv, store } = createMockKV();
  return {
    store,
    env: {
      GITHUB_TOKEN: 'ghp_test',
      GITHUB_REPO: 'RaufGlasgow/Sorting-History',
      BUGS_REPO_PAT: 'ghp_bugs',
      BUGS_REPO: 'RaufGlasgow/sortinghistory-bugs',
      WEBHOOK_SECRET: 'whsec_test',
      AUTHORIZED_USERS: 'RaufGlasgow',
      AUTH_TOKEN: 'auth-token',
      RESEND_API_KEY: 're_test_key',
      OWNER_EMAIL: 'owner@example.com',
      CASE_REPORT_TOKEN: VALID_TOKEN,
      SCREENSHOTS_BUCKET: {} as R2Bucket,
      PIPELINE_KV: kv,
      BBE_DB: createSqliteD1().db,
      ...overrides,
    },
  };
}

function createTestCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext;
}

function sampleFixReadyPayload(overrides: Partial<CaseReportPayload> = {}): CaseReportPayload {
  return {
    issue: 775,
    title: '[Bug] Voting box stays on main menu after voting',
    reporter_words: 'I voted for this month category and when I went back to the main menu the vote box was still there.',
    device_line: 'iPhone 16 Pro, iOS 18.4, App 1.1.25 (152), MainMenu',
    outcome: 'fix_ready',
    duplicate_of: null,
    text_line: 'Voting banner stays visible after voting when no epic vote is open',
    summary_plain: 'After voting for this month\'s new category and returning to the main menu, the voting prompt box stayed visible.',
    cause_plain: 'For Historian players, the main menu checked for a completed epic ballot without first checking whether an epic ballot is open this month.',
    fix_plain: 'Updated the main menu banner check to look at the loaded epic ballot configuration first and treat voting as finished when no epic vote is open.',
    cause_files: ['Views/ModernMainMenuView.swift:839', 'Views/ModernMainMenuView.swift:1134'],
    branch: 'bugfix/775',
    commit: '2fea2159c61e46df3e90ea2a8c960844ba3944e6',
    rounds: 1,
    tests: {
      status: 'pass',
      exit_code: 0,
      executed: 489,
      failed: 0,
      log: 'fix-round1-tests.log',
    },
    open_findings: [],
    reply_draft: 'Thanks for reporting this! Your vote was safely recorded. We found why the banner stayed on screen and have a fix ready for the next update.',
    issue_url: 'https://github.com/RaufGlasgow/Sorting-History/issues/775',
    ...overrides,
  };
}

function makePostRequest(
  body: string | object,
  options: { token?: string | null; query?: string; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...options.headers,
  };
  if (options.token !== null) {
    headers['Authorization'] = `Bearer ${options.token ?? VALID_TOKEN}`;
  }
  const url = `https://sortinghistory.com/api/case-report${options.query || ''}`;
  return new Request(url, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/case-report', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('{"id":"email_123"}', { status: 200 }));
    (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('authentication and server configuration', () => {
    it('returns 503 when CASE_REPORT_TOKEN secret is missing or blank', async () => {
      const { env: envMissing } = createTestEnv({ CASE_REPORT_TOKEN: undefined });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp1 = await worker.fetch(makePostRequest(sampleFixReadyPayload()), envMissing as any, createTestCtx());
      expect(resp1.status).toBe(503);

      const { env: envBlank } = createTestEnv({ CASE_REPORT_TOKEN: '   ' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp2 = await worker.fetch(makePostRequest(sampleFixReadyPayload()), envBlank as any, createTestCtx());
      expect(resp2.status).toBe(503);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(envMissing.PIPELINE_KV.put).not.toHaveBeenCalled();
    });

    it('returns 401 when Authorization header is missing', async () => {
      const { env } = createTestEnv();
      const req = makePostRequest(sampleFixReadyPayload(), { token: null });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());

      expect(resp.status).toBe(401);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns 401 when bearer token is wrong (same length or different length)', async () => {
      const { env } = createTestEnv();

      const sameLenWrong = makePostRequest(sampleFixReadyPayload(), {
        token: 'X'.repeat(VALID_TOKEN.length),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp1 = await worker.fetch(sameLenWrong, env as any, createTestCtx());
      expect(resp1.status).toBe(401);

      const diffLenWrong = makePostRequest(sampleFixReadyPayload(), { token: 'short' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp2 = await worker.fetch(diffLenWrong, env as any, createTestCtx());
      expect(resp2.status).toBe(401);

      const nonBearer = new Request('https://sortinghistory.com/api/case-report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${VALID_TOKEN}`,
        },
        body: JSON.stringify(sampleFixReadyPayload()),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp3 = await worker.fetch(nonBearer, env as any, createTestCtx());
      expect(resp3.status).toBe(401);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns 405 for GET /api/case-report', async () => {
      const { env } = createTestEnv();
      const req = new Request('https://sortinghistory.com/api/case-report', { method: 'GET' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());
      expect(resp.status).toBe(405);
    });
  });

  describe('body size and validation', () => {
    it('returns 413 when body exceeds 64 KB', async () => {
      const { env } = createTestEnv();
      const oversized = sampleFixReadyPayload({
        reporter_words: 'A'.repeat(CASE_REPORT_MAX_BODY_BYTES + 100),
      });
      const req = makePostRequest(oversized);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());

      expect(resp.status).toBe(413);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(env.PIPELINE_KV.put).not.toHaveBeenCalled();
    });

    it('returns 413 when multi-byte UTF-8 body exceeds 64 KB even if character count is under 64K', async () => {
      const { env } = createTestEnv();
      // 20,000 4-byte emoji = 80,000 UTF-8 bytes (> 65,536)
      const oversizedUtf8 = sampleFixReadyPayload({
        reporter_words: '🚀'.repeat(20_000),
      });
      const req = makePostRequest(oversizedUtf8);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());

      expect(resp.status).toBe(413);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('allows a body of exactly 64 KB', async () => {
      const { env } = createTestEnv();
      const base = sampleFixReadyPayload({ reporter_words: '' });
      const baseBytes = new TextEncoder().encode(JSON.stringify(base)).byteLength;
      const paddingLen = CASE_REPORT_MAX_BODY_BYTES - baseBytes;
      const exactBody = JSON.stringify({ ...base, reporter_words: 'A'.repeat(paddingLen) });
      expect(new TextEncoder().encode(exactBody).byteLength).toBe(CASE_REPORT_MAX_BODY_BYTES);

      const req = makePostRequest(exactBody);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());
      expect(resp.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('returns 400 for invalid JSON, bad types, bad issue_url, and bad branch', async () => {
      const { env } = createTestEnv();

      const badCases: Array<string | object> = [
        '{not valid json',
        [],
        {},
        { ...sampleFixReadyPayload(), issue: '775' },
        { ...sampleFixReadyPayload(), issue: 0 },
        { ...sampleFixReadyPayload(), outcome: 'unknown_outcome' },
        { ...sampleFixReadyPayload(), issue_url: 'https://evil.example/issues/775' },
        {
          ...sampleFixReadyPayload(),
          issue_url: 'https://github.com/RaufGlasgow/Sorting-History/issues/',
        },
        {
          ...sampleFixReadyPayload(),
          issue_url: 'https://github.com/RaufGlasgow/Sorting-History/issues/../../other/repo/issues/1',
        },
        { ...sampleFixReadyPayload(), branch: 'main' },
        { ...sampleFixReadyPayload(), branch: 'bugfix/abc' },
        { ...sampleFixReadyPayload(), branch: 'bugfix/775/extra' },
        { ...sampleFixReadyPayload(), rounds: -1 },
        { ...sampleFixReadyPayload(), duplicate_of: '773' },
        { ...sampleFixReadyPayload(), cause_files: 'Views/Foo.swift:10' },
        { ...sampleFixReadyPayload(), open_findings: [42] },
        { ...sampleFixReadyPayload(), tests: 123 },
      ];

      for (const badBody of badCases) {
        const req = makePostRequest(badBody);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const resp = await worker.fetch(req, env as any, createTestCtx());
        expect(resp.status).toBe(400);
      }

      expect(fetchMock).not.toHaveBeenCalled();
      expect(env.PIPELINE_KV.put).not.toHaveBeenCalled();
    });
  });

  describe('sending, idempotency, and preview', () => {
    it('sends exactly one email and sets PIPELINE_KV with 90-day TTL for a good body', async () => {
      const { env, store } = createTestEnv();
      const payload = sampleFixReadyPayload();
      const req = makePostRequest(payload);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());
      const json = (await resp.json()) as Record<string, unknown>;

      expect(resp.status).toBe(200);
      expect(json.ok).toBe(true);
      expect(json.sent).toBe(true);
      expect(json.duplicate).toBe(false);
      expect(json.key).toBe('case-report:775:fix_ready');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [resendUrl, resendInit] = fetchMock.mock.calls[0];
      expect(resendUrl).toBe('https://api.resend.com/emails');
      const sentBody = JSON.parse(resendInit.body as string);
      expect(sentBody.to).toEqual(['owner@example.com']);
      expect(sentBody.subject).toBe(
        'Bug #775: Fix ready to test - Voting banner stays visible after voting when no epic vote is open',
      );
      expect(sentBody.html).toContain('https://github.com/RaufGlasgow/Sorting-History/tree/bugfix/775');
      expect(sentBody.html).toContain('https://github.com/RaufGlasgow/Sorting-History/issues/775');
      expect(sentBody.html).toContain('Open the report');
      expect(sentBody.text).toContain('Bug #775');

      expect(env.PIPELINE_KV.put).toHaveBeenCalledTimes(1); // idempotency key (newest-email marker lives in D1)
      expect(env.PIPELINE_KV.put).toHaveBeenCalledWith(
        'case-report:775:fix_ready',
        expect.any(String),
        { expirationTtl: CASE_REPORT_KV_TTL_SECONDS },
      );
      expect(store.has('case-report:775:fix_ready')).toBe(true);
    });

    it('returns 200 with no second send on repeat request for same issue and outcome', async () => {
      const { env } = createTestEnv();
      const payload = sampleFixReadyPayload();

      // First request sends
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const first = await worker.fetch(makePostRequest(payload), env as any, createTestCtx());
      expect(first.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(env.PIPELINE_KV.put).toHaveBeenCalledTimes(1);

      // Second request with same issue + outcome is a no-op 200
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const second = await worker.fetch(makePostRequest(payload), env as any, createTestCtx());
      const secondJson = (await second.json()) as Record<string, unknown>;
      expect(second.status).toBe(200);
      expect(secondJson.ok).toBe(true);
      expect(secondJson.sent).toBe(false);
      expect(secondJson.duplicate).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(env.PIPELINE_KV.put).toHaveBeenCalledTimes(1); // no new writes on a duplicate
    });

    it('sends again when the same issue has a different outcome', async () => {
      const { env } = createTestEnv();
      const firstPayload = sampleFixReadyPayload({ outcome: 'needs_person', open_findings: ['Check restart'] });
      const secondPayload = sampleFixReadyPayload({ outcome: 'fix_ready' });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp1 = await worker.fetch(makePostRequest(firstPayload), env as any, createTestCtx());
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp2 = await worker.fetch(makePostRequest(secondPayload), env as any, createTestCtx());

      expect(resp1.status).toBe(200);
      expect(resp2.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(env.PIPELINE_KV.put).toHaveBeenCalledWith(
        'case-report:775:needs_person',
        expect.any(String),
        { expirationTtl: CASE_REPORT_KV_TTL_SECONDS },
      );
      expect(env.PIPELINE_KV.put).toHaveBeenCalledWith(
        'case-report:775:fix_ready',
        expect.any(String),
        { expirationTtl: CASE_REPORT_KV_TTL_SECONDS },
      );
    });

    it('does not set PIPELINE_KV when Resend send fails', async () => {
      fetchMock.mockResolvedValueOnce(new Response('resend down', { status: 500 }));
      const { env, store } = createTestEnv();
      const req = makePostRequest(sampleFixReadyPayload());
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());

      expect(resp.status).toBe(502);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(env.PIPELINE_KV.put).not.toHaveBeenCalled();
      expect(store.size).toBe(0);
    });

    it('returns text/html with preview=1, sends nothing, and neither reads nor writes KV', async () => {
      const { env } = createTestEnv();
      const req = makePostRequest(sampleFixReadyPayload(), { query: '?preview=1' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());
      const body = await resp.text();

      expect(resp.status).toBe(200);
      expect(resp.headers.get('Content-Type')).toContain('text/html');
      expect(resp.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
      expect(body).toContain('<!DOCTYPE html>');
      expect(body).toContain('What the player said');
      expect(body).toContain('What we found');
      expect(body).toContain('What we did');
      expect(body).toContain('Suggested reply');
      expect(body).toContain('Open the report');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(env.PIPELINE_KV.get).not.toHaveBeenCalled();
      expect(env.PIPELINE_KV.put).not.toHaveBeenCalled();
    });
  });

  describe('HTML escaping and layout', () => {
    it('escapes <script> and HTML characters in reporter_words and all other fields', async () => {
      const { env } = createTestEnv();
      const xssPayload = sampleFixReadyPayload({
        outcome: 'needs_person',
        reporter_words: 'Broken card <script>alert("xss")</script> & "quotes"',
        device_line: 'iPhone <img src=x onerror=alert(1)>',
        text_line: 'Card <script>x()</script>',
        summary_plain: 'Summary <b>bold</b>',
        cause_plain: 'Cause <script>y()</script>',
        fix_plain: 'Fix <svg onload=alert(1)>',
        cause_files: ['Views/<Bad>.swift:10'],
        open_findings: ['Finding <script>z()</script>'],
        reply_draft: 'Reply <a href="javascript:alert(1)">click</a>',
        tests: '<script>t()</script>',
      });

      const req = makePostRequest(xssPayload, { query: '?preview=1' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resp = await worker.fetch(req, env as any, createTestCtx());
      const html = await resp.text();

      expect(resp.status).toBe(200);
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<img src=x');
      expect(html).not.toContain('<svg ');
      expect(html).not.toContain('href="javascript:');
      expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(html).toContain('Finding &lt;script&gt;z()&lt;/script&gt;');
      expect(html).toContain('Views/&lt;Bad&gt;.swift:10');
      expect(html).toContain('&lt;script&gt;t()&lt;/script&gt;');
    });

    it('renders panels in the exact specified order with branded layout and no <style> tag', () => {
      const email = buildCaseReportEmail(sampleFixReadyPayload());

      expect(email.html).toContain('https://sortinghistory.com/images/app-icon.png');
      expect(email.html).toContain('Sorting History &mdash; Learn history by playing it');
      expect(email.html).not.toContain('<style');

      const idxPlayer = email.html.indexOf('What the player said');
      const idxDevice = email.html.indexOf('Device:');
      const idxFound = email.html.indexOf('What we found');
      const idxDid = email.html.indexOf('What we did');
      const idxBranch = email.html.indexOf('https://github.com/RaufGlasgow/Sorting-History/tree/bugfix/775');
      const idxReply = email.html.indexOf('Suggested reply');
      const idxButton = email.html.indexOf('Open the report');
      const idxFooter = email.html.indexOf('Sorting History &mdash; Learn history by playing it');

      expect(idxPlayer).toBeGreaterThan(-1);
      expect(idxDevice).toBeGreaterThan(idxPlayer);
      expect(idxFound).toBeGreaterThan(idxDevice);
      expect(idxDid).toBeGreaterThan(idxFound);
      expect(idxBranch).toBeGreaterThan(idxDid);
      expect(idxReply).toBeGreaterThan(idxDid);
      expect(idxButton).toBeGreaterThan(idxReply);
      expect(idxFooter).toBeGreaterThan(idxButton);

      expect(email.html).toContain('All 489 tests passed');
      expect(email.html).toContain('1 round');
    });

    it('formats subjects and outcome sections correctly across all 7 outcomes', () => {
      const cases: Array<{
        outcome: CaseReportPayload['outcome'];
        duplicate_of?: number | null;
        expectedSubjectPrefix: string;
        open_findings?: string[];
        branch?: string | null;
      }> = [
        {
          outcome: 'fix_ready',
          expectedSubjectPrefix: 'Bug #775: Fix ready to test - Short summary',
          branch: 'bugfix/775',
        },
        {
          outcome: 'needs_person',
          expectedSubjectPrefix: 'Bug #775: Needs a person - Short summary',
          open_findings: ['Persist freeze coverage across app restarts'],
          branch: 'bugfix/775',
        },
        {
          outcome: 'not_a_bug',
          expectedSubjectPrefix: 'Bug #775: Not a bug - Short summary',
        },
        {
          outcome: 'feature_wish',
          expectedSubjectPrefix: 'Bug #775: Feature wish - Short summary',
        },
        {
          outcome: 'needs_info',
          expectedSubjectPrefix: 'Bug #775: Need more info - Short summary',
        },
        {
          outcome: 'duplicate',
          duplicate_of: 626,
          expectedSubjectPrefix: 'Bug #775: Same as #626 - Short summary',
        },
        {
          outcome: 'failed',
          expectedSubjectPrefix: 'Bug #775: Could not work it out - Short summary',
        },
      ];

      for (const c of cases) {
        const email = buildCaseReportEmail(
          sampleFixReadyPayload({
            outcome: c.outcome,
            duplicate_of: c.duplicate_of ?? null,
            text_line: 'Short summary',
            open_findings: c.open_findings ?? [],
            branch: c.branch ?? null,
          }),
        );

        expect(email.subject).toBe(c.expectedSubjectPrefix);

        if (c.outcome === 'fix_ready') {
          expect(email.html).toContain('https://github.com/RaufGlasgow/Sorting-History/tree/bugfix/775');
        } else {
          expect(email.html).not.toContain('https://github.com/RaufGlasgow/Sorting-History/tree/bugfix/775');
        }

        if (c.outcome === 'needs_person') {
          expect(email.html).toContain('Persist freeze coverage across app restarts');
        }
      }
    });

    it('accepts a valid not_a_bug payload with null optional fields', () => {
      const result = validateCaseReport({
        issue: 773,
        title: '[Bug] Freezes stopped at 12',
        reporter_words: 'I did not get my monthly freezes this month.',
        device_line: 'iPhone 15, iOS 18.3, App 1.1.25 (151)',
        outcome: 'not_a_bug',
        duplicate_of: null,
        text_line: 'Monthly freezes stop at the 12-freeze limit, as designed',
        summary_plain: 'Player already had 12 freezes, which is the current maximum.',
        cause_plain: 'The app caps streak freezes at 12 by design.',
        fix_plain: null,
        cause_files: [],
        branch: null,
        commit: null,
        rounds: 0,
        tests: null,
        open_findings: [],
        reply_draft: 'Thanks for writing in! Right now freezes top out at 12, so no extra freezes were added.',
        issue_url: 'https://github.com/RaufGlasgow/Sorting-History/issues/773',
      });

      expect(result.valid).toBe(true);
      if (result.valid) {
        const email = buildCaseReportEmail(result.data);
        expect(email.subject).toBe(
          'Bug #773: Not a bug - Monthly freezes stop at the 12-freeze limit, as designed',
        );
        expect(email.html).toContain('working as designed');
        expect(email.html).not.toContain('/tree/bugfix/');
      }
    });
  });
});
