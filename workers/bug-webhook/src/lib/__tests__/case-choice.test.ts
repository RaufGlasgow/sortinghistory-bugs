// PIPE-SEMI-AUTO-BUG-FIX-001 AC5.5: choice buttons, pickup, ask-player, reward skip list, Monday alert cron.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../bbe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../bbe')>();
  return {
    ...actual,
    initSchemaAndImport: vi.fn(async () => 0),
    runWeeklyDigest: vi.fn(async () => ({ skipped: true, body: '' })),
    runInventoryAlertCheck: vi.fn(async () => {}),
    fetchReporterEmailFromIssue: vi.fn(async () => ({ email: 'player@example.com', gameLanguage: null, locale: null })),
  };
});

import worker from '../../index';
import * as bbe from '../../bbe';
import { allowedChoices, buildChoiceLinks, signChoice } from '../case-choice';
import { createSqliteD1, type SqliteDb } from './sqlite-d1';
import { buildCaseReportEmail, type CaseReportPayload } from '../case-report-email';

const TOKEN = 'test-case-report-secret-token-2026';
const SECRET = 'test-choice-secret';
const ORIGIN = 'https://bug-webhook.example.workers.dev';

function createMockKV(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    list: vi.fn(async (opts?: { prefix?: string }) => ({
      keys: [...store.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    })),
  } as unknown as KVNamespace;
  return { store, kv };
}

// D1 state helpers over the real SQLite behind env.BBE_DB.
type TestEnv = { __sqlite: SqliteDb };
const RECENT = () => new Date().toISOString();
function ensure(env: unknown) {
  const raw = (env as TestEnv).__sqlite;
  raw.exec('CREATE TABLE IF NOT EXISTS case_report_latest (issue INTEGER PRIMARY KEY, outcome TEXT NOT NULL, attempt INTEGER NOT NULL, sent_at TEXT NOT NULL)');
  raw.exec('CREATE TABLE IF NOT EXISTS case_choices (issue INTEGER PRIMARY KEY, outcome TEXT NOT NULL, choice TEXT NOT NULL, attempt INTEGER NOT NULL, at_ms INTEGER NOT NULL, acked_at TEXT)');
  return raw;
}
function setLatest(env: unknown, issue: number, outcome: string, attempt: number, sentAt: string = RECENT()) {
  ensure(env).prepare('INSERT OR REPLACE INTO case_report_latest VALUES (?, ?, ?, ?)').run(issue, outcome, attempt, sentAt);
}
function getLatest(env: unknown, issue: number) {
  return ensure(env).prepare('SELECT outcome, attempt, sent_at FROM case_report_latest WHERE issue = ?').get(issue) as
    | { outcome: string; attempt: number; sent_at: string }
    | undefined;
}
function setChoice(env: unknown, c: { issue: number; outcome: string; choice: string; attempt?: number; at: string; picked?: boolean }) {
  ensure(env)
    .prepare('INSERT OR REPLACE INTO case_choices VALUES (?, ?, ?, ?, ?, ?)')
    .run(c.issue, c.outcome, c.choice, c.attempt ?? 1, Date.parse(c.at), c.picked ? RECENT() : null);
}
function getChoice(env: unknown, issue: number) {
  return ensure(env).prepare('SELECT * FROM case_choices WHERE issue = ?').get(issue) as
    | { issue: number; outcome: string; choice: string; attempt: number; at_ms: number; acked_at: string | null }
    | undefined;
}
function countChoices(env: unknown): number {
  return Number((ensure(env).prepare('SELECT COUNT(*) AS n FROM case_choices').get() as { n: number }).n);
}

function createEnv(overrides: Record<string, unknown> = {}) {
  const { kv, store } = createMockKV();
  return {
    store,
    env: {
      GITHUB_TOKEN: 'ghp_test',
      GITHUB_REPO: 'RaufGlasgow/Sorting-History',
      RESEND_API_KEY: 're_test_key',
      OWNER_EMAIL: 'owner@example.com',
      CASE_REPORT_TOKEN: TOKEN,
      CASE_CHOICE_SECRET: SECRET,
      PIPELINE_KV: kv,
      ...(() => {
        const d1 = createSqliteD1();
        return { BBE_DB: d1.db, __sqlite: d1.raw };
      })(),
      ...overrides,
    },
  };
}

function ctx(): ExecutionContext {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (req: Request, env: any) => worker.fetch(req, env, ctx());

async function choiceQuery(issue: number, outcome: string, choice: string, sig?: string, attempt = 1): Promise<string> {
  const s = sig ?? (await signChoice(SECRET, issue, outcome as never, attempt, choice as never));
  return new URLSearchParams({ issue: String(issue), outcome, attempt: String(attempt), choice, sig: s }).toString();
}

function payload(overrides: Partial<CaseReportPayload> = {}): CaseReportPayload {
  return {
    issue: 775,
    title: 'Voting box stays',
    reporter_words: 'The vote box <b>stayed</b>.',
    device_line: 'iPhone',
    outcome: 'fix_ready',
    text_line: 'Banner stays after voting',
    branch: 'bugfix/775',
    issue_url: 'https://github.com/RaufGlasgow/Sorting-History/issues/775',
    ...overrides,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async () => new Response('{"id":"email_1"}', { status: 200 }));
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});
afterEach(() => {
  vi.clearAllMocks();
});

describe('choice buttons in the case-report email', () => {
  it('offers the right choices per outcome', () => {
    expect(allowedChoices('fix_ready')).toEqual(['ship', 'dont_ship']);
    expect(allowedChoices('change_ready')).toEqual(['ship', 'dont_ship']);
    expect(allowedChoices('needs_info')).toEqual(['ask_player', 'leave_it']);
    for (const o of ['needs_person', 'not_a_bug', 'feature_wish', 'duplicate', 'failed'] as const) {
      expect(allowedChoices(o)).toEqual(['change_anyway', 'leave_it']);
    }
  });

  it('renders signed buttons with labels, and none without a secret', async () => {
    const links = await buildChoiceLinks({ CASE_CHOICE_SECRET: SECRET }, ORIGIN, 775, 'fix_ready');
    const email = buildCaseReportEmail(payload(), links);
    expect(email.html).toContain('Ship this fix');
    expect(email.html).toContain('Don&#39;t ship');
    expect(email.html).toContain(`${ORIGIN}/api/case-choice?issue=775&amp;outcome=fix_ready&amp;attempt=1&amp;choice=ship&amp;sig=`);
    expect(email.html).not.toContain('<b>stayed</b>');
    expect(email.text).toContain('YOUR CHOICE');

    const notBug = buildCaseReportEmail(
      payload({ outcome: 'not_a_bug' }),
      await buildChoiceLinks({ CASE_CHOICE_SECRET: SECRET }, ORIGIN, 775, 'not_a_bug'),
    );
    expect(notBug.html).toContain('Fix or change it anyway');
    expect(notBug.html).toContain('Leave it');

    const change = buildCaseReportEmail(
      payload({ outcome: 'change_ready' }),
      await buildChoiceLinks({ CASE_CHOICE_SECRET: SECRET }, ORIGIN, 775, 'change_ready'),
    );
    expect(change.subject).toContain('Change ready to test');
    expect(change.html).toContain('Ship this change');

    expect(await buildChoiceLinks({}, ORIGIN, 775, 'fix_ready')).toEqual([]);
  });

  it('case-report preview includes the buttons and sends nothing', async () => {
    const { env } = createEnv();
    const req = new Request('https://w.example/api/case-report?preview=1', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload()),
    });
    const resp = await call(req, env);
    expect(resp.status).toBe(200);
    const html = await resp.text();
    expect(html).toContain('https://w.example/api/case-choice?issue=775');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('case-report attempt', () => {
  it('a rerun (attempt 2) with the same outcome sends a new email; same attempt does not', async () => {
    const { env } = createEnv();
    const post = (body: object) =>
      call(new Request('https://w.example/api/case-report', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }), env);
    expect(await (await post(payload({ outcome: 'needs_person', branch: null }))).json()).toMatchObject({ sent: true });
    expect(await (await post(payload({ outcome: 'needs_person', branch: null, attempt: 2 }))).json()).toMatchObject({ sent: true });
    expect(await (await post(payload({ outcome: 'needs_person', branch: null, attempt: 2 }))).json()).toMatchObject({ duplicate: true });
    expect((await post(payload({ attempt: 0 }))).status).toBe(400);
  });
});

describe('/api/case-choice', () => {
  it('GET shows a confirm page and stores nothing', async () => {
    const { env, store } = createEnv();
    const resp = await call(new Request(`${ORIGIN}/api/case-choice?${await choiceQuery(775, 'fix_ready', 'ship')}`), env);
    expect(resp.status).toBe(200);
    const html = await resp.text();
    expect(html).toContain('Ship the fix for bug #775?');
    expect(html).toContain('method="POST"');
    // Readable on a phone: the page sets the phone width and uses large text (Ra'uf 2026-12-04).
    expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
    expect(html).toMatch(/<button[^>]*font-size:20px/);
    expect(countChoices(env)).toBe(0);
  });

  it('POST with a good sig stores the choice', async () => {
    const { env, store } = createEnv();
    setLatest(env, 775, 'fix_ready', 1, '2026-12-04T09:00:00.000Z');
    const resp = await call(
      new Request(`${ORIGIN}/api/case-choice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: await choiceQuery(775, 'fix_ready', 'ship'),
      }),
      env,
    );
    expect(resp.status).toBe(200);
    const rec = (getChoice(env, 775) ?? {});
    expect(rec).toMatchObject({ issue: 775, outcome: 'fix_ready', choice: 'ship', acked_at: null });
  });

  it('wrong or missing sig = 403 and nothing stored', async () => {
    const { env, store } = createEnv();
    const bad = await signChoice('other-secret', 775, 'fix_ready', 1, 'ship');
    for (const query of [
      await choiceQuery(775, 'fix_ready', 'ship', bad),
      'issue=775&outcome=fix_ready&attempt=1&choice=ship',
    ]) {
      const resp = await call(
        new Request(`${ORIGIN}/api/case-choice`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: query,
        }),
        env,
      );
      expect(resp.status).toBe(403);
    }
    // A sig for one choice does not work for another.
    const shipSig = await signChoice(SECRET, 775, 'fix_ready', 1, 'ship');
    const swapped = await call(
      new Request(`${ORIGIN}/api/case-choice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: await choiceQuery(775, 'fix_ready', 'dont_ship', shipSig),
      }),
      env,
    );
    expect(swapped.status).toBe(403);
    expect(countChoices(env)).toBe(0);
  });

  it('an older email (other outcome or attempt) is refused; the newest one works', async () => {
    const { env, store } = createEnv();
    setLatest(env, 775, 'fix_ready', 2);
    const post = async (q: string) =>
      call(new Request(`${ORIGIN}/api/case-choice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: q,
      }), env);
    expect((await post(await choiceQuery(775, 'fix_ready', 'ship'))).status).toBe(409);
    expect((await post(await choiceQuery(775, 'needs_person', 'change_anyway', undefined, 2))).status).toBe(409);
    expect((getChoice(env, 775) !== undefined)).toBe(false);
    expect((await post(await choiceQuery(775, 'fix_ready', 'ship', undefined, 2))).status).toBe(200);
    expect(getChoice(env, 775)!.attempt).toBe(2);
  });

  it('the same choice tapped again keeps its first record (no new at)', async () => {
    const { env, store } = createEnv();
    setLatest(env, 775, 'fix_ready', 1, '2026-12-04T09:00:00.000Z');
    const post = async () =>
      call(new Request(`${ORIGIN}/api/case-choice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: await choiceQuery(775, 'fix_ready', 'ship'),
      }), env);
    await post();
    const first = JSON.stringify(getChoice(env, 775));
    await new Promise((r) => setTimeout(r, 5));
    const again = await post();
    expect(again.status).toBe(200);
    expect(await again.text()).toContain('already recorded');
    expect(JSON.stringify(getChoice(env, 775))).toBe(first);
  });

  it('a successful case-report email marks itself as the latest', async () => {
    const { env, store } = createEnv();
    await call(new Request('https://w.example/api/case-report', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload({ outcome: 'needs_person', branch: null, attempt: 3 })),
    }), env);
    expect(getLatest(env, 775)).toMatchObject({ outcome: 'needs_person', attempt: 3 });
  });

  it('a failed latest-report write returns 503 and the retry repairs it without a second email', async () => {
    const { env, store } = createEnv();
    setLatest(env, 775, 'fix_ready', 2);
    const db = env.BBE_DB as unknown as { prepare: (q: string) => unknown };
    const realPrepare = db.prepare.bind(db);
    let failLatest = true;
    db.prepare = (q: string) => {
      if (failLatest && q.includes('INSERT INTO case_report_latest')) throw new Error('injected');
      return realPrepare(q);
    };
    const send = () =>
      call(new Request('https://w.example/api/case-report', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload({ attempt: 3 })),
      }), env);
    const first = await send();
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ sent: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    failLatest = false;
    const retry = await send();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ duplicate: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getLatest(env, 775)).toMatchObject({ outcome: 'fix_ready', attempt: 3 });
    expect(JSON.parse(store.get('case-report:775:fix_ready:a3')!).latest_recorded).toBe(true);
  });

  it('an older attempt sent or repaired late never replaces a newer latest marker', async () => {
    const { env, store } = createEnv();
    setLatest(env, 775, 'needs_person', 3, '2026-12-04T09:00:00.000Z');
    store.set('case-report:775:fix_ready:a2', JSON.stringify({ issue: 775, outcome: 'fix_ready', latest_recorded: false }));
    const send = (attempt: number) =>
      call(new Request('https://w.example/api/case-report', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload({ attempt })),
      }), env);
    expect((await send(2)).status).toBe(200);
    expect(getLatest(env, 775)).toMatchObject({ outcome: 'needs_person', attempt: 3 });
    const old = await call(new Request(`${ORIGIN}/api/case-choice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: await choiceQuery(775, 'fix_ready', 'ship', undefined, 2),
    }), env);
    expect(old.status).toBe(409);
  });

  it('a repair of an earlier send of the same attempt never replaces a later send', async () => {
    const { env, store } = createEnv();
    setLatest(env, 775, 'fix_ready', 2, '2026-12-04T12:00:00.000Z');
    store.set('case-report:775:needs_info:a2', JSON.stringify({ issue: 775, outcome: 'needs_info', sent_at: '2026-12-04T11:00:00.000Z', latest_recorded: false }));
    const retry = await call(new Request('https://w.example/api/case-report', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload({ outcome: 'needs_info', branch: null, attempt: 2 })),
    }), env);
    expect(retry.status).toBe(200);
    expect(getLatest(env, 775)).toMatchObject({ outcome: 'fix_ready', attempt: 2 });
  });

  it('no latest marker (never written or expired) = the email is refused and nothing is stored', async () => {
    const { env, store } = createEnv();
    const resp = await call(new Request(`${ORIGIN}/api/case-choice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: await choiceQuery(775, 'fix_ready', 'ship'),
    }), env);
    expect(resp.status).toBe(409);
    expect((getChoice(env, 775) !== undefined)).toBe(false);
    setChoice(env, { issue: 775, outcome: 'fix_ready', choice: 'ship', attempt: 1, at: '2026-12-04T10:00:00.000Z', picked: false });
    const list = (await (await call(new Request(`${ORIGIN}/api/case-choices`, { headers: { Authorization: `Bearer ${TOKEN}` } }), env)).json()) as { choices: unknown[] };
    expect(list.choices).toEqual([]);
  });

  it('two identical taps at once keep one record; after the ack it never comes back (Codex r7)', async () => {
    const { env } = createEnv();
    setLatest(env, 775, 'fix_ready', 1);
    const tap = async () =>
      call(new Request(`${ORIGIN}/api/case-choice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: await choiceQuery(775, 'fix_ready', 'ship'),
      }), env);
    await Promise.all([tap(), tap()]);
    const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const list = (await (await call(new Request(`${ORIGIN}/api/case-choices`, { headers: auth }), env)).json()) as { choices: { at: string }[] };
    expect(list.choices).toHaveLength(1);
    await call(new Request(`${ORIGIN}/api/case-choices/ack`, { method: 'POST', headers: auth, body: JSON.stringify({ issue: 775, at: list.choices[0].at }) }), env);
    await tap();
    const after = (await (await call(new Request(`${ORIGIN}/api/case-choices`, { headers: auth }), env)).json()) as { choices: unknown[] };
    expect(after.choices).toEqual([]);
  });

  it('an email over 90 days old is out of date (Codex r5)', async () => {
    const { env } = createEnv();
    setLatest(env, 775, 'fix_ready', 1, new Date(Date.now() - 100 * 24 * 3600 * 1000).toISOString());
    const resp = await call(new Request(`${ORIGIN}/api/case-choice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: await choiceQuery(775, 'fix_ready', 'ship'),
    }), env);
    expect(resp.status).toBe(409);
    expect(countChoices(env)).toBe(0);
  });

  it('two overlapping case-report requests send one owner email', async () => {
    const { env } = createEnv();
    const send = () =>
      call(new Request('https://w.example/api/case-report', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload({ attempt: 4 })),
      }), env);
    const [a, b] = await Promise.all([send(), send()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The loser sees either "in progress" (503, retried) or the finished send (200 duplicate).
    expect([200, 503]).toContain(a.status);
    expect([200, 503]).toContain(b.status);
  });

  it('lost KV record + failed marker: the retry repairs from D1, no second email, no endless 503 (Codex r8)', async () => {
    const { env } = createEnv();
    const kv = env.PIPELINE_KV as unknown as { put: ReturnType<typeof vi.fn> };
    const realPut = kv.put.getMockImplementation()!;
    let broken = true;
    kv.put.mockImplementation(async (key: string, value: string) => {
      if (broken && key.startsWith('case-report:')) throw new Error('kv down');
      return realPut(key, value);
    });
    const db = env.BBE_DB as unknown as { prepare: (q: string) => unknown };
    const realPrepare = db.prepare.bind(db);
    db.prepare = (q: string) => {
      if (broken && q.includes('INSERT INTO case_report_latest')) throw new Error('d1 marker down');
      return realPrepare(q);
    };
    const send = () =>
      call(new Request('https://w.example/api/case-report', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload({ attempt: 5 })),
      }), env);
    expect((await send()).status).toBe(503);
    broken = false;
    const retry = await send();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ duplicate: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getLatest(env, 775)).toMatchObject({ outcome: 'fix_ready', attempt: 5 });
  });

  it('a changed choice in the same millisecond gets a new id, so an ack of the old one leaves it open (Codex r9)', async () => {
    const { env } = createEnv();
    setLatest(env, 775, 'fix_ready', 1);
    const at = '2026-12-04T10:00:00.000Z';
    setChoice(env, { issue: 775, outcome: 'fix_ready', choice: 'ship', at });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(at));
    try {
      await call(new Request(`${ORIGIN}/api/case-choice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: await choiceQuery(775, 'fix_ready', 'dont_ship'),
      }), env);
    } finally {
      vi.useRealTimers();
    }
    const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const ack = await call(new Request(`${ORIGIN}/api/case-choices/ack`, { method: 'POST', headers: auth, body: JSON.stringify({ issue: 775, at }) }), env);
    expect(await ack.json()).toMatchObject({ acked: false, reason: 'newer-choice' });
    const list = (await (await call(new Request(`${ORIGIN}/api/case-choices`, { headers: auth }), env)).json()) as { choices: { choice: string }[] };
    expect(list.choices.map((c) => c.choice)).toEqual(['dont_ship']);
  });

  it('a choice not allowed for the outcome = 400', async () => {
    const { env, store } = createEnv();
    const resp = await call(new Request(`${ORIGIN}/api/case-choice?${await choiceQuery(773, 'not_a_bug', 'ship')}`), env);
    expect(resp.status).toBe(400);
    expect(countChoices(env)).toBe(0);
  });

  it('no secret configured = 503', async () => {
    const { env } = createEnv({ CASE_CHOICE_SECRET: undefined });
    const resp = await call(new Request(`${ORIGIN}/api/case-choice?${await choiceQuery(775, 'fix_ready', 'ship')}`), env);
    expect(resp.status).toBe(503);
  });

  it('escapes params on the confirm page', async () => {
    const { env } = createEnv();
    const resp = await call(new Request(`${ORIGIN}/api/case-choice?issue=775&outcome=%3Cscript%3E&choice=ship&sig=x`), env);
    expect(resp.status).toBe(400);
    expect(await resp.text()).not.toContain('<script>');
  });
});

describe('/api/case-choices list + ack', () => {
  const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

  it('needs the token', async () => {
    const { env } = createEnv();
    expect((await call(new Request(`${ORIGIN}/api/case-choices`), env)).status).toBe(401);
    expect(
      (await call(new Request(`${ORIGIN}/api/case-choices/ack`, { method: 'POST', body: '{}' }), env)).status,
    ).toBe(401);
  });

  it('lists unpicked choices; ack marks the exact one picked; an old at leaves the newer choice', async () => {
    const { env, store } = createEnv();
    setLatest(env, 775, 'fix_ready', 1, '2026-12-04T09:00:00.000Z');
    setChoice(env, { issue: 775, outcome: 'fix_ready', choice: 'ship', at: '2026-12-04T10:00:00.000Z', picked: false });
    setChoice(env, { issue: 773, outcome: 'not_a_bug', choice: 'leave_it', at: '2026-12-04T09:00:00.000Z', picked: true });

    const list = await call(new Request(`${ORIGIN}/api/case-choices`, { headers: auth }), env);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { choices: { issue: number }[] };
    expect(body.choices.map((c) => c.issue)).toEqual([775]);

    const old = await call(
      new Request(`${ORIGIN}/api/case-choices/ack`, { method: 'POST', headers: auth, body: JSON.stringify({ issue: 775, at: '2026-12-04T08:00:00.000Z' }) }),
      env,
    );
    expect(await old.json()).toMatchObject({ acked: false, reason: 'newer-choice' });
    expect(getChoice(env, 775)!.acked_at).toBeNull();

    const ok = await call(
      new Request(`${ORIGIN}/api/case-choices/ack`, { method: 'POST', headers: auth, body: JSON.stringify({ issue: 775, at: '2026-12-04T10:00:00.000Z' }) }),
      env,
    );
    expect(await ok.json()).toMatchObject({ acked: true });
    // The ack is its own key: the choice record itself is never rewritten.
    expect(getChoice(env, 775)!.acked_at).not.toBeNull();
    expect(getChoice(env, 775)!.choice).toBe('ship');

    const after = (await (await call(new Request(`${ORIGIN}/api/case-choices`, { headers: auth }), env)).json()) as { choices: unknown[] };
    expect(after.choices).toEqual([]);

    // A newer tap after the ack shows up again.
    setChoice(env, { issue: 775, outcome: 'fix_ready', choice: 'dont_ship', at: '2026-12-04T11:00:00.000Z', picked: false });
    const again = (await (await call(new Request(`${ORIGIN}/api/case-choices`, { headers: auth }), env)).json()) as { choices: { choice: string }[] };
    expect(again.choices.map((c) => c.choice)).toEqual(['dont_ship']);
  });

  it('a choice from an email that a newer report replaced is not handed to the Mac', async () => {
    const { env, store } = createEnv();
    setChoice(env, { issue: 775, outcome: 'fix_ready', choice: 'ship', attempt: 1, at: '2026-12-04T10:00:00.000Z', picked: false });
    setLatest(env, 775, 'needs_person', 2);
    const list = (await (await call(new Request(`${ORIGIN}/api/case-choices`, { headers: auth }), env)).json()) as { choices: unknown[] };
    expect(list.choices).toEqual([]);
    setLatest(env, 775, 'fix_ready', 1);
    const current = (await (await call(new Request(`${ORIGIN}/api/case-choices`, { headers: auth }), env)).json()) as { choices: unknown[] };
    expect(current.choices).toHaveLength(1);
  });
});

describe('/api/case-ask-player', () => {
  const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  const req = (body: object, headers: Record<string, string> = auth) =>
    new Request(`${ORIGIN}/api/case-ask-player`, { method: 'POST', headers, body: JSON.stringify(body) });

  it('401 without the token', async () => {
    const { env } = createEnv();
    expect((await call(req({ issue: 1, question: 'q' }, {}), env)).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends once to the reporter, repeat sends nothing', async () => {
    const { env } = createEnv();
    const first = await call(req({ issue: 790, question: 'Which <b>screen</b> were you on?' }), env);
    expect(await first.json()).toMatchObject({ sent: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.to).toEqual(['player@example.com']);
    expect(sent.html).not.toContain('<b>screen</b>');
    // Replies reach the public contact address; the owner's private address never goes to a player.
    expect(sent.from).toBe('Sorting History <hello@sortinghistory.com>');
    expect(JSON.stringify(sent)).not.toContain('owner@example.com');

    const second = await call(req({ issue: 790, question: 'Which <b>screen</b> were you on?' }), env);
    expect(await second.json()).toMatchObject({ sent: false, duplicate: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('two overlapping requests email the player once', async () => {
    let releaseLookup!: () => void;
    const gate = new Promise<void>((r) => (releaseLookup = r));
    vi.mocked(bbe.fetchReporterEmailFromIssue).mockImplementation(async () => {
      await gate;
      return { email: 'player@example.com', gameLanguage: null, locale: null };
    });
    const { env } = createEnv();
    const a = call(req({ issue: 792, question: 'Which screen?' }), env);
    const b = call(req({ issue: 792, question: 'Which screen?' }), env);
    await new Promise((r) => setTimeout(r, 5));
    releaseLookup();
    const bodies = await Promise.all([a, b].map(async (p) => (await p).json()));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodies.filter((x) => (x as { sent: boolean }).sent)).toHaveLength(1);
    vi.mocked(bbe.fetchReporterEmailFromIssue).mockReset();
    vi.mocked(bbe.fetchReporterEmailFromIssue).mockResolvedValue({ email: 'player@example.com', gameLanguage: null, locale: null });
  });

  it('a failed send releases the claim so the retry sends', async () => {
    const { env } = createEnv();
    fetchMock.mockResolvedValueOnce(new Response('{"error":"x"}', { status: 500 }));
    expect((await call(req({ issue: 793, question: 'q?' }), env)).status).toBe(502);
    const retry = await call(req({ issue: 793, question: 'q?' }), env);
    expect(await retry.json()).toMatchObject({ sent: true });
  });

  it('404 when no reporter email is found', async () => {
    vi.mocked(bbe.fetchReporterEmailFromIssue).mockResolvedValueOnce({ email: null, gameLanguage: null, locale: null });
    const { env } = createEnv();
    const resp = await call(req({ issue: 791, question: 'q?' }), env);
    expect(resp.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('reward skip list + Monday alert', () => {
  it('isSkippedRewardEmail matches trimmed, case-insensitive entries only', () => {
    const env = { BBE_SKIP_EMAILS: ' Owner@Example.com , kid@example.com,' };
    expect(bbe.isSkippedRewardEmail(env, 'owner@example.com')).toBe(true);
    expect(bbe.isSkippedRewardEmail(env, ' KID@example.com ')).toBe(true);
    expect(bbe.isSkippedRewardEmail(env, 'player@example.com')).toBe(false);
    expect(bbe.isSkippedRewardEmail({}, 'owner@example.com')).toBe(false);
  });

  it('the Monday cron runs the inventory/expiry alert check', async () => {
    const { env } = createEnv();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await worker.scheduled({ cron: '0 9 * * 1', scheduledTime: Date.now() } as any, env as any, ctx());
    expect(bbe.runWeeklyDigest).toHaveBeenCalledTimes(1);
    expect(bbe.runInventoryAlertCheck).toHaveBeenCalledTimes(1);
  });
});
