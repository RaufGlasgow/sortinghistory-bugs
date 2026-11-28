import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { escapeHtml } from '../html-escape';
import worker, { pipelineConfirmHtml } from '../../index';

const EXPECTED_BASE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const FORM_GET_ENDPOINTS = [
  '/api/pipeline/approve',
  '/api/pipeline/reject',
  '/api/pipeline/redo',
  '/api/pipeline/retry-triage',
  '/api/pipeline/comment',
  '/api/pipeline/rework',
  '/api/pipeline/review-build',
  '/api/pipeline/approve-merge',
  '/api/pipeline/merge',
];

function createTestEnv(overrides: Record<string, unknown> = {}) {
  return {
    GITHUB_TOKEN: 'ghp_test',
    GITHUB_REPO: 'owner/private',
    BUGS_REPO_PAT: 'ghp_bugs',
    BUGS_REPO: 'owner/bugs',
    WEBHOOK_SECRET: 'whsec_test',
    AUTHORIZED_USERS: 'owner',
    AUTH_TOKEN: 'valid-secret-token',
    RESEND_API_KEY: 're_test',
    OWNER_EMAIL: 'owner@example.com',
    SCREENSHOTS_BUCKET: {} as R2Bucket,
    PIPELINE_KV: {
      get: vi.fn(async () => null),
      put: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      list: vi.fn(async () => ({ keys: [], list_complete: true, cacheStatus: null })),
      getWithMetadata: vi.fn(async () => ({ value: null, metadata: null, cacheStatus: null })),
    } as unknown as KVNamespace,
    ...overrides,
  };
}

function createTestCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext;
}

describe('escapeHtml', () => {
  it('escapes all 5 HTML special characters (&, <, >, ", \')', () => {
    expect(escapeHtml('&')).toBe('&amp;');
    expect(escapeHtml('<')).toBe('&lt;');
    expect(escapeHtml('>')).toBe('&gt;');
    expect(escapeHtml('"')).toBe('&quot;');
    expect(escapeHtml("'")).toBe('&#39;');
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('leaves safe strings unchanged', () => {
    expect(escapeHtml('Issue #42 - Sorting History')).toBe('Issue #42 - Sorting History');
    expect(escapeHtml('')).toBe('');
  });
});

describe('pipelineConfirmHtml escaping', () => {
  it('escapes XSS payload in token, issueNumber, and actionUrl with no raw <script>', () => {
    const payload = '"><script>alert(1)</script>';
    const html = pipelineConfirmHtml(
      'approve',
      '42\'"><script>x()</script>',
      payload,
      'https://example.com/api/pipeline/approve?a=1&b="><script>y()</script>',
      'test-nonce',
    );

    expect(html).not.toContain('<script>');
    expect(html).not.toContain('onclick');
    expect(html).toContain('<script nonce="test-nonce">');
    expect(html).toContain('value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(html).toContain('42&#39;&quot;&gt;&lt;script&gt;x()&lt;/script&gt;');
    expect(html).toContain('action="https://example.com/api/pipeline/approve?a=1&amp;b=&quot;&gt;&lt;script&gt;y()&lt;/script&gt;"');
  });
});

describe('GET pipeline handlers auth gate and CSP headers', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ title: 'Test', body: '**Contact Email:** a@b.com', state: 'closed' }), { status: 200 }));
    (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(FORM_GET_ENDPOINTS)('GET %s rejects wrong token with 403, no form, no raw <script>, and strict CSP', async (path) => {
    const xssToken = encodeURIComponent('"><script>alert(1)</script>');
    const req = new Request(`https://bugs.example.com${path}?issue=42&token=${xssToken}`, { method: 'GET' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv() as any, createTestCtx());
    const body = await resp.text();

    expect(resp.status).toBe(403);
    expect(resp.headers.get('Content-Type')).toContain('text/html');
    expect(resp.headers.get('Content-Security-Policy')).toBe(EXPECTED_BASE_CSP);
    expect(body).not.toContain('<form');
    expect(body).not.toContain('<script');
    expect(body).toContain('Unauthorized');
  });

  it.each(FORM_GET_ENDPOINTS)('GET %s rejects missing token with 403 and no form', async (path) => {
    const req = new Request(`https://bugs.example.com${path}?issue=42`, { method: 'GET' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv() as any, createTestCtx());
    const body = await resp.text();

    expect(resp.status).toBe(403);
    expect(resp.headers.get('Content-Security-Policy')).toBe(EXPECTED_BASE_CSP);
    expect(body).not.toContain('<form');
  });

  it('GET /api/pipeline/approve with valid token returns 200 form, strict CSP, and escapes special chars in token', async () => {
    const specialToken = `sec"ret'<>token&1`;
    const req = new Request(
      `https://bugs.example.com/api/pipeline/approve?issue=42&token=${encodeURIComponent(specialToken)}`,
      { method: 'GET' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv({ AUTH_TOKEN: specialToken }) as any, createTestCtx());
    const body = await resp.text();
    const csp = resp.headers.get('Content-Security-Policy') || '';

    expect(resp.status).toBe(200);
    const match = csp.match(/script-src 'nonce-([^']+)'/);
    expect(match).not.toBeNull();
    expect(csp).toBe(`${EXPECTED_BASE_CSP}; script-src 'nonce-${match![1]}'`);
    expect(body).toContain('<form');
    expect(body).toContain(`value="${escapeHtml(specialToken)}"`);
    expect(body).toContain(`<script nonce="${match![1]}">`);
    expect(body).not.toContain('<script>');
    expect(body).not.toContain('onclick');
  });

  it.each([
    '/api/pipeline/approve',
    '/api/pipeline/reject',
    '/api/pipeline/comment',
    '/api/pipeline/redo',
    '/api/pipeline/review-build',
    '/api/pipeline/approve-merge',
    '/api/pipeline/merge',
  ])('GET %s with valid token uses a nonced script instead of inline onclick for Cancel', async (path) => {
    const req = new Request(
      `https://bugs.example.com${path}?issue=42&token=valid-secret-token`,
      { method: 'GET' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv() as any, createTestCtx());
    const body = await resp.text();
    const csp = resp.headers.get('Content-Security-Policy') || '';

    expect(resp.status).toBe(200);
    expect(body).not.toContain('onclick');
    const match = csp.match(/script-src 'nonce-([^']+)'/);
    expect(match).not.toBeNull();
    expect(csp).toBe(`${EXPECTED_BASE_CSP}; script-src 'nonce-${match![1]}'`);
    expect(body).toContain(`<script nonce="${match![1]}">`);
  });

  it('GET /api/pipeline/rework with valid token emits matching per-response CSP script nonce', async () => {
    const req = new Request(
      'https://bugs.example.com/api/pipeline/rework?issue=42&token=valid-secret-token',
      { method: 'GET' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv() as any, createTestCtx());
    const body = await resp.text();
    const csp = resp.headers.get('Content-Security-Policy') || '';

    expect(resp.status).toBe(200);
    expect(body).not.toContain('onclick');
    const match = csp.match(/script-src 'nonce-([^']+)'/);
    expect(match).not.toBeNull();
    expect(csp).toBe(`${EXPECTED_BASE_CSP}; script-src 'nonce-${match![1]}'`);
    expect(body).toContain(`<script nonce="${match![1]}">`);
  });

  it('GET /api/pipeline/handoff with valid token emits matching CSP nonce and does not interpolate URL in <script>', async () => {
    const req = new Request(
      'https://bugs.example.com/api/pipeline/handoff?issue=42&token=valid-secret-token',
      { method: 'GET' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv() as any, createTestCtx());
    const body = await resp.text();
    const csp = resp.headers.get('Content-Security-Policy') || '';

    expect(resp.status).toBe(200);
    const match = csp.match(/script-src 'nonce-([^']+)'/);
    expect(match).not.toBeNull();
    expect(body).toContain(`<script nonce="${match![1]}">`);
    expect(body).not.toContain('onclick="copyUrl()"');
    expect(body).toContain("document.getElementById('download-btn').href");
  });

  it('HTML error, HEAD, and POST error responses carry the strict CSP header', async () => {
    const env = createTestEnv();
    const ctx = createTestCtx();

    // HEAD response
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const headResp = await worker.fetch(new Request('https://bugs.example.com/api/pipeline/approve', { method: 'HEAD' }), env as any, ctx);
    expect(headResp.status).toBe(200);
    expect(headResp.headers.get('Content-Security-Policy')).toBe(EXPECTED_BASE_CSP);

    // 400 invalid issue with valid token
    const badIssueResp = await worker.fetch(
      new Request('https://bugs.example.com/api/pipeline/approve?issue=abc&token=valid-secret-token', { method: 'GET' }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      env as any,
      ctx,
    );
    expect(badIssueResp.status).toBe(400);
    expect(badIssueResp.headers.get('Content-Security-Policy')).toBe(EXPECTED_BASE_CSP);

    // 405 method not allowed
    const deleteResp = await worker.fetch(
      new Request('https://bugs.example.com/api/pipeline/approve', { method: 'DELETE' }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      env as any,
      ctx,
    );
    expect(deleteResp.status).toBe(405);
    expect(deleteResp.headers.get('Content-Security-Policy')).toBe(EXPECTED_BASE_CSP);

    // POST wrong token still returns 403 Unauthorized with CSP
    const form = new FormData();
    form.set('token', 'wrong');
    form.set('issue', '42');
    const postResp = await worker.fetch(
      new Request('https://bugs.example.com/api/pipeline/approve', { method: 'POST', body: form }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      env as any,
      ctx,
    );
    expect(postResp.status).toBe(403);
    expect(postResp.headers.get('Content-Security-Policy')).toBe(EXPECTED_BASE_CSP);
  });
});
