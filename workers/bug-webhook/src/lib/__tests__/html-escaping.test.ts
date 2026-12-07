import { describe, it, expect, vi } from 'vitest';
import { escapeHtml } from '../html-escape';
import worker from '../../index';

const RETIRED_PIPELINE_ENDPOINTS = [
  '/api/pipeline/approve',
  '/api/pipeline/reject',
  '/api/pipeline/redo',
  '/api/pipeline/retry-triage',
  '/api/pipeline/comment',
  '/api/pipeline/rework',
  '/api/pipeline/review-build',
  '/api/pipeline/approve-merge',
  '/api/pipeline/merge',
  '/api/pipeline/handoff',
  '/api/pipeline/fix-locally',
  '/api/pipeline/handoff-file',
];

function createTestEnv(overrides: Record<string, unknown> = {}) {
  return {
    GITHUB_TOKEN: 'ghp_test',
    GITHUB_REPO: 'owner/private',
    BUGS_REPO_PAT: 'ghp_bugs',
    BUGS_REPO: 'owner/bugs',
    WEBHOOK_SECRET: 'whsec_test',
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

describe('retired /api/pipeline/* routes (AC6.2)', () => {
  it.each(RETIRED_PIPELINE_ENDPOINTS)('GET %s returns 404', async (path) => {
    const req = new Request(`https://bugs.example.com${path}?issue=42`, { method: 'GET' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv() as any, createTestCtx());
    expect(resp.status).toBe(404);
  });

  it.each(RETIRED_PIPELINE_ENDPOINTS)('POST %s returns 404 without falling through to /api/bug', async (path) => {
    const req = new Request(`https://bugs.example.com${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'Should not create an issue' }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv() as any, createTestCtx());
    expect(resp.status).toBe(404);
  });

  it('GET /api/pipeline/health still returns 200 JSON', async () => {
    const req = new Request('https://bugs.example.com/api/pipeline/health', { method: 'GET' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await worker.fetch(req, createTestEnv() as any, createTestCtx());
    expect(resp.status).toBe(200);
    const body = await resp.json() as { digest: { status: string }; worker_version: string };
    expect(body.digest.status).toBe('unknown');
    expect(body.worker_version).toBe('5.2');
  });
});
