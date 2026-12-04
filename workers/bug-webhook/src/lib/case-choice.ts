// PIPE-SEMI-AUTO-BUG-FIX-001 AC5.1-AC5.3 (+ ask-player for AC5.7):
// Ra'uf's choice buttons in the case-report email, stored in PIPELINE_KV and
// picked up by the Mac.
//
// Safety rules:
//   - GET never changes anything (mail apps and link scanners open links on
//     their own). GET shows a confirm page with one POST button.
//   - Every button link carries sig = HMAC-SHA256(CASE_CHOICE_SECRET,
//     "<issue>|<outcome>|<choice>"), compared in constant time.
//   - A choice must be allowed for the outcome it was offered for.
//   - The Mac endpoints use the existing CASE_REPORT_TOKEN bearer.

import { escapeHtml } from './html-escape';
import type { D1DatabaseLike } from '../bbe';
import {
  escapeHtmlWithBreaks,
  renderEmailFooter,
  renderEmailHeader,
  renderEmailPanel,
  renderEmailShell,
} from './email-layout';
import {
  CASE_REPORT_KV_TTL_SECONDS,
  CASE_REPORT_OUTCOMES,
  authorizeCaseReportBearer,
  readBodyWithLimit,
  timingSafeEqualStrings,
  type CaseReportOutcome,
} from './case-report-email';
import { sendOwnerEmail, type SendOwnerEmailEnv } from './send-owner-email';

export const CASE_CHOICES = ['ship', 'dont_ship', 'change_anyway', 'leave_it', 'ask_player'] as const;
export type CaseChoice = (typeof CASE_CHOICES)[number];

export const CASE_CHOICE_KV_PREFIX = 'case-choice:';
// Acks live under their own key per (issue, at), so an ack never rewrites the
// choice record and cannot overwrite a newer tap (Codex P2, 2026-12-04).
export const CASE_CHOICE_ACK_PREFIX = 'case-choice-ack:';
export function ackKey(issue: number, at: string): string {
  return `${CASE_CHOICE_ACK_PREFIX}${issue}:${at}`;
}
const ASK_PLAYER_KV_PREFIX = 'case-ask-player:';
const MAX_SMALL_BODY_BYTES = 16 * 1024;

const CHOICE_SET = new Set<string>(CASE_CHOICES);
// Read lazily: case-report-email imports this module too (no top-level use of its exports).
function isOutcome(value: string): value is CaseReportOutcome {
  return (CASE_REPORT_OUTCOMES as readonly string[]).includes(value);
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export interface CaseChoiceEnv extends SendOwnerEmailEnv {
  CASE_REPORT_TOKEN?: string;
  CASE_CHOICE_SECRET?: string;
  PIPELINE_KV: KVNamespace;
  BBE_DB?: D1DatabaseLike; // transactional claims for player emails (KV has no compare-and-set)
}

// Codex r6 P2: two overlapping ask-player requests must not both email the player.
// A D1 row is the atomic claim; a claim older than CLAIM_STALE_MS (worker died mid-send) can be retaken.
const CLAIM_STALE_MS = 10 * 60 * 1000;
async function claimSend(db: D1DatabaseLike, key: string): Promise<boolean> {
  await db.prepare('CREATE TABLE IF NOT EXISTS case_send_claims (key TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL)').run();
  const now = Date.now();
  const res = await db
    .prepare(
      'INSERT INTO case_send_claims (key, claimed_at) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET claimed_at = excluded.claimed_at WHERE case_send_claims.claimed_at < ?3',
    )
    .bind(key, now, now - CLAIM_STALE_MS)
    .run();
  return ((res as { meta?: { changes?: number } }).meta?.changes ?? 0) === 1;
}
async function releaseSend(db: D1DatabaseLike, key: string): Promise<void> {
  await db.prepare('DELETE FROM case_send_claims WHERE key = ?1').bind(key).run();
}

export interface CaseChoiceRecord {
  issue: number;
  outcome: CaseReportOutcome;
  choice: CaseChoice;
  attempt: number;
  at: string;
  picked: boolean; // always false when stored; acks are separate keys
}

const LATEST_REPORT_PREFIX = 'case-report-latest:';
export function latestReportKey(issue: number): string {
  return `${LATEST_REPORT_PREFIX}${issue}`;
}
interface LatestReport {
  outcome: string;
  attempt: number;
  sent_at?: string; // ISO time the email went out; orders two sends of the same attempt
}
function parseLatest(raw: string | null): LatestReport | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as LatestReport;
    return v && typeof v.outcome === 'string' && typeof v.attempt === 'number' ? v : null;
  } catch {
    return null;
  }
}
/** One rule for "is this the newest email's decision?" (choice page + Mac pickup list).
 *  Codex r5 P2: no marker (never written, or expired after 90 days) = not current: fail closed. */
function isCurrentReport(latest: LatestReport | null, outcome: string, attempt: number): boolean {
  return latest !== null && latest.outcome === outcome && latest.attempt === attempt;
}
/** Called after a case-report email goes out: only that email's buttons stay valid. */
export async function recordLatestReport(
  env: { PIPELINE_KV: KVNamespace },
  issue: number,
  outcome: CaseReportOutcome,
  attempt: number,
  sentAt: string,
): Promise<void> {
  // Codex r4/r5 P2: never move backwards. Order = (attempt, sent_at), so a delayed send or a
  // repair retry of an older email never replaces a newer one's marker (that would re-enable
  // the older email's buttons). KV has no compare-and-set; the Mac sends one report at a time.
  const current = parseLatest(await env.PIPELINE_KV.get(latestReportKey(issue)));
  if (current) {
    if (current.attempt > attempt) return;
    if (current.attempt === attempt && (current.sent_at ?? '') > sentAt) return;
  }
  await env.PIPELINE_KV.put(latestReportKey(issue), JSON.stringify({ outcome, attempt, sent_at: sentAt }), {
    expirationTtl: CASE_REPORT_KV_TTL_SECONDS,
  });
}

export interface CaseChoiceLink {
  choice: CaseChoice;
  label: string;
  href: string;
  primary: boolean;
}

/** Which choices each outcome offers, in button order (first = primary). */
export function allowedChoices(outcome: CaseReportOutcome): CaseChoice[] {
  switch (outcome) {
    case 'fix_ready':
    case 'change_ready':
      return ['ship', 'dont_ship'];
    case 'needs_info':
      return ['ask_player', 'leave_it'];
    default:
      return ['change_anyway', 'leave_it'];
  }
}

export function choiceLabel(choice: CaseChoice, outcome: CaseReportOutcome): string {
  switch (choice) {
    case 'ship':
      return outcome === 'change_ready' ? 'Ship this change' : 'Ship this fix';
    case 'dont_ship':
      return "Don't ship";
    case 'change_anyway':
      return 'Fix or change it anyway';
    case 'leave_it':
      return 'Leave it';
    case 'ask_player':
      return 'Ask the player';
  }
}

function confirmQuestion(choice: CaseChoice, outcome: CaseReportOutcome, issue: number): string {
  switch (choice) {
    case 'ship':
      return outcome === 'change_ready'
        ? `Ship the change for bug #${issue}?`
        : `Ship the fix for bug #${issue}?`;
    case 'dont_ship':
      return `Don't ship the fix for bug #${issue}?`;
    case 'change_anyway':
      return `Fix or change bug #${issue} anyway?`;
    case 'leave_it':
      return `Leave bug #${issue} as it is?`;
    case 'ask_player':
      return `Send the question to the player who reported bug #${issue}?`;
  }
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function signChoice(
  secret: string,
  issue: number,
  outcome: CaseReportOutcome,
  attempt: number,
  choice: CaseChoice,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${issue}|${outcome}|${attempt}|${choice}`));
  return toHex(mac);
}

function hasSecret(env: { CASE_CHOICE_SECRET?: string }): env is { CASE_CHOICE_SECRET: string } {
  return typeof env.CASE_CHOICE_SECRET === 'string' && env.CASE_CHOICE_SECRET.trim().length > 0;
}

/**
 * Signed button links for an email. Returns [] when CASE_CHOICE_SECRET is not
 * set (the email still goes out, without choice buttons).
 */
export async function buildChoiceLinks(
  env: { CASE_CHOICE_SECRET?: string },
  origin: string,
  issue: number,
  outcome: CaseReportOutcome,
  attempt = 1,
): Promise<CaseChoiceLink[]> {
  if (!hasSecret(env)) return [];
  const choices = allowedChoices(outcome);
  const links: CaseChoiceLink[] = [];
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i];
    const sig = await signChoice(env.CASE_CHOICE_SECRET, issue, outcome, attempt, choice);
    const params = new URLSearchParams({
      issue: String(issue),
      outcome,
      attempt: String(attempt),
      choice,
      sig,
    });
    links.push({
      choice,
      label: choiceLabel(choice, outcome),
      href: `${origin}/api/case-choice?${params.toString()}`,
      primary: i === 0,
    });
  }
  return links;
}

function pageResponse(title: string, bodyHtml: string, status: number, headerBg = '#8B6914'): Response {
  const html = renderEmailShell({
    headerHtml: renderEmailHeader({
      badge: 'Bug check',
      title,
      backgroundColor: headerBg,
      badgeBackgroundColor: '#6b5010',
    }),
    bodyHtml,
    footerHtml: renderEmailFooter('Bug check choice'),
  });
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PAGE_CSP,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}

function messagePage(title: string, message: string, status: number, headerBg?: string): Response {
  return pageResponse(
    title,
    `<p style="margin:0;font-size:16px;color:#222222;line-height:1.5;">${escapeHtml(message)}</p>`,
    status,
    headerBg,
  );
}

interface ParsedChoiceParams {
  issue: number;
  outcome: CaseReportOutcome;
  attempt: number;
  choice: CaseChoice;
  sig: string;
}

function parseChoiceParams(
  params: URLSearchParams,
): { ok: true; value: ParsedChoiceParams } | { ok: false; status: number; message: string } {
  const issueRaw = params.get('issue') || '';
  const outcome = params.get('outcome') || '';
  const choice = params.get('choice') || '';
  const sig = params.get('sig') || '';
  const attemptRaw = params.get('attempt') || '';
  if (!/^[0-9]{1,4}$/.test(attemptRaw) || Number(attemptRaw) <= 0) {
    return { ok: false, status: 400, message: 'This link is not complete.' };
  }
  if (!/^[0-9]{1,9}$/.test(issueRaw) || Number(issueRaw) <= 0) {
    return { ok: false, status: 400, message: 'This link is not complete.' };
  }
  if (!isOutcome(outcome) || !CHOICE_SET.has(choice)) {
    return { ok: false, status: 400, message: 'This link is not complete.' };
  }
  if (!allowedChoices(outcome as CaseReportOutcome).includes(choice as CaseChoice)) {
    return { ok: false, status: 400, message: 'That choice does not fit this report.' };
  }
  if (!/^[0-9a-f]{64}$/.test(sig)) {
    return { ok: false, status: 403, message: 'This link is not valid.' };
  }
  return {
    ok: true,
    value: {
      issue: Number(issueRaw),
      outcome: outcome as CaseReportOutcome,
      attempt: Number(attemptRaw),
      choice: choice as CaseChoice,
      sig,
    },
  };
}

/** GET = confirm page (changes nothing). POST = verify and store. */
export async function handleCaseChoicePage(
  request: Request,
  env: CaseChoiceEnv,
  url: URL,
): Promise<Response> {
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200 });
  }
  if (request.method !== 'GET' && request.method !== 'POST') {
    return messagePage('Not allowed', 'This page only opens from the email buttons.', 405);
  }
  if (!hasSecret(env)) {
    return messagePage('Not set up', 'Choices are not switched on yet.', 503);
  }

  let params = url.searchParams;
  if (request.method === 'POST') {
    const body = await readBodyWithLimit(request, MAX_SMALL_BODY_BYTES);
    if (body.tooLarge) return messagePage('Too large', 'This request is too large.', 413);
    params = new URLSearchParams(body.text);
  }

  const parsed = parseChoiceParams(params);
  if (!parsed.ok) {
    return messagePage('Link problem', parsed.message, parsed.status, '#b91c1c');
  }
  const { issue, outcome, attempt, choice, sig } = parsed.value;
  const expected = await signChoice(env.CASE_CHOICE_SECRET, issue, outcome, attempt, choice);
  if (!(await timingSafeEqualStrings(sig, expected))) {
    return messagePage('Link problem', 'This link is not valid.', 403, '#b91c1c');
  }

  if (request.method === 'GET') {
    const fields: [string, string][] = [
      ['issue', String(issue)],
      ['outcome', outcome],
      ['attempt', String(attempt)],
      ['choice', choice],
      ['sig', sig],
    ];
    const hidden = fields
      .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
      .join('');
    const form = `<form method="POST" action="/api/case-choice" style="margin:20px 0 0 0;text-align:center;">${hidden}<button type="submit" style="display:inline-block;padding:14px 24px;background:#166534;color:#ffffff;border:none;border-radius:8px;font-size:16px;font-weight:700;cursor:pointer;">${escapeHtml(`Yes: ${choiceLabel(choice, outcome)}`)}</button></form>`;
    return pageResponse(
      `Bug #${issue}`,
      `<p style="margin:0;font-size:17px;color:#222222;font-weight:600;line-height:1.5;">${escapeHtml(confirmQuestion(choice, outcome, issue))}</p>${form}<p style="margin:16px 0 0 0;font-size:13px;color:#666666;text-align:center;">Nothing happens until you tap the button.</p>`,
      200,
    );
  }

  const choiceKey = `${CASE_CHOICE_KV_PREFIX}${issue}`;
  let latest: LatestReport | null;
  let existing: CaseChoiceRecord | null;
  try {
    latest = parseLatest(await env.PIPELINE_KV.get(latestReportKey(issue)));
    existing = parseRecord(await env.PIPELINE_KV.get(choiceKey));
  } catch (err) {
    console.error(`case-choice: PIPELINE_KV.get failed for #${issue}:`, err);
    return messagePage('Not saved', 'Your choice could not be saved. Please tap the email button again.', 503, '#b91c1c');
  }
  // Codex r2 P2: an older email (earlier outcome or attempt) must not change the current decision.
  if (!isCurrentReport(latest, outcome, attempt)) {
    return messagePage(
      'Out of date',
      `This email is out of date. Please use the newest email for bug #${issue}.`,
      409,
      '#b91c1c',
    );
  }
  // Codex r2 P2: the same choice tapped again (refresh, double tap) keeps its first record,
  // so once the Mac has acted on it, it never comes back as new.
  const sameChoice = existing
    && existing.outcome === outcome
    && (existing.attempt ?? 1) === attempt
    && existing.choice === choice;
  if (sameChoice) {
    return messagePage(
      `Bug #${issue}`,
      `Got it: ${choiceLabel(choice, outcome)}. This was already recorded.`,
      200,
      '#166534',
    );
  }

  const record: CaseChoiceRecord = {
    issue,
    outcome,
    choice,
    attempt,
    at: new Date().toISOString(),
    picked: false,
  };
  try {
    await env.PIPELINE_KV.put(choiceKey, JSON.stringify(record), {
      expirationTtl: CASE_REPORT_KV_TTL_SECONDS,
    });
  } catch (err) {
    console.error(`case-choice: PIPELINE_KV.put failed for #${issue}:`, err);
    return messagePage('Not saved', 'Your choice could not be saved. Please tap the email button again.', 503, '#b91c1c');
  }
  return messagePage(
    `Bug #${issue}`,
    `Got it: ${choiceLabel(choice, outcome)}. The Mac picks this up within 10 minutes.`,
    200,
    '#166534',
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function parseRecord(raw: string | null): CaseChoiceRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as CaseChoiceRecord;
    if (!value || typeof value.issue !== 'number' || typeof value.at !== 'string') return null;
    return value;
  } catch {
    return null;
  }
}

/** GET /api/case-choices: unpicked choices for the Mac. */
export async function handleCaseChoicesList(request: Request, env: CaseChoiceEnv): Promise<Response> {
  const denied = await authorizeCaseReportBearer(request, env);
  if (denied) return denied;
  if (request.method !== 'GET') return jsonResponse({ error: 'Method not allowed' }, 405);

  const choices: Omit<CaseChoiceRecord, 'picked'>[] = [];
  try {
    let cursor: string | undefined;
    do {
      const page = await env.PIPELINE_KV.list({ prefix: CASE_CHOICE_KV_PREFIX, cursor });
      for (const key of page.keys) {
        const record = parseRecord(await env.PIPELINE_KV.get(key.name));
        if (record && !record.picked && (await env.PIPELINE_KV.get(ackKey(record.issue, record.at))) === null) {
          // Codex r3 P2: a choice made on an email that a newer report has since replaced is never handed out.
          const latest = parseLatest(await env.PIPELINE_KV.get(latestReportKey(record.issue)));
          if (!isCurrentReport(latest, record.outcome, record.attempt ?? 1)) continue;
          choices.push({
            issue: record.issue,
            outcome: record.outcome,
            choice: record.choice,
            attempt: record.attempt ?? 1,
            at: record.at,
          });
        }
      }
      cursor = page.list_complete ? undefined : (page as { cursor?: string }).cursor;
    } while (cursor);
  } catch (err) {
    console.error('case-choices: list failed:', err);
    return jsonResponse({ error: 'Choice store unavailable' }, 503);
  }
  choices.sort((a, b) => a.at.localeCompare(b.at));
  return jsonResponse({ choices });
}

/** POST /api/case-choices/ack {issue, at}: marks that exact choice picked. */
export async function handleCaseChoicesAck(request: Request, env: CaseChoiceEnv): Promise<Response> {
  const denied = await authorizeCaseReportBearer(request, env);
  if (denied) return denied;
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  const body = await readBodyWithLimit(request, MAX_SMALL_BODY_BYTES);
  if (body.tooLarge) return jsonResponse({ error: 'Too large' }, 413);
  let parsed: { issue?: unknown; at?: unknown };
  try {
    parsed = JSON.parse(body.text);
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400);
  }
  if (typeof parsed.issue !== 'number' || !Number.isInteger(parsed.issue) || parsed.issue <= 0 || typeof parsed.at !== 'string') {
    return jsonResponse({ error: 'issue (number) and at (string) are required' }, 400);
  }

  const key = `${CASE_CHOICE_KV_PREFIX}${parsed.issue}`;
  let record: CaseChoiceRecord | null;
  try {
    record = parseRecord(await env.PIPELINE_KV.get(key));
  } catch (err) {
    console.error(`case-choices ack: get failed for ${key}:`, err);
    return jsonResponse({ error: 'Choice store unavailable' }, 503);
  }
  if (!record) return jsonResponse({ ok: false, acked: false, reason: 'not-found' }, 404);
  if (record.at !== parsed.at) {
    // A newer tap replaced this one: keep it for the next pickup.
    return jsonResponse({ ok: true, acked: false, reason: 'newer-choice' });
  }
  try {
    if ((await env.PIPELINE_KV.get(ackKey(record.issue, record.at))) !== null) {
      return jsonResponse({ ok: true, acked: true, already: true });
    }
    await env.PIPELINE_KV.put(ackKey(record.issue, record.at), new Date().toISOString(), {
      expirationTtl: CASE_REPORT_KV_TTL_SECONDS,
    });
  } catch (err) {
    console.error(`case-choices ack: ack write failed for #${record.issue}:`, err);
    return jsonResponse({ error: 'Choice store unavailable' }, 503);
  }
  return jsonResponse({ ok: true, acked: true });
}

export interface AskPlayerDeps {
  fetchReporterEmail: (issue: number) => Promise<string | null>;
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/**
 * POST /api/case-ask-player {issue, question}: emails the reporter the
 * question (the investigation's reply draft). Once per issue + question.
 */
export async function handleCaseAskPlayer(
  request: Request,
  env: CaseChoiceEnv,
  deps: AskPlayerDeps,
): Promise<Response> {
  const denied = await authorizeCaseReportBearer(request, env);
  if (denied) return denied;
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  const body = await readBodyWithLimit(request, MAX_SMALL_BODY_BYTES);
  if (body.tooLarge) return jsonResponse({ error: 'Too large' }, 413);
  let parsed: { issue?: unknown; question?: unknown };
  try {
    parsed = JSON.parse(body.text);
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400);
  }
  const issue = parsed.issue;
  const question = typeof parsed.question === 'string' ? parsed.question.trim() : '';
  if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0 || !question || question.length > 4000) {
    return jsonResponse({ error: 'issue (number) and question (1-4000 chars) are required' }, 400);
  }

  const kvKey = `${ASK_PLAYER_KV_PREFIX}${issue}:${await sha256Hex(question)}`;
  try {
    if ((await env.PIPELINE_KV.get(kvKey)) !== null) {
      return jsonResponse({ ok: true, sent: false, duplicate: true });
    }
  } catch (err) {
    console.error(`case-ask-player: get failed for #${issue}:`, err);
    return jsonResponse({ error: 'Idempotency store unavailable' }, 503);
  }

  if (!env.BBE_DB) return jsonResponse({ error: 'Claim store unavailable' }, 503);
  const db = env.BBE_DB;
  try {
    if (!(await claimSend(db, kvKey))) return jsonResponse({ ok: true, sent: false, duplicate: true, in_progress: true });
  } catch (err) {
    console.error(`case-ask-player: claim failed for #${issue}:`, err);
    return jsonResponse({ error: 'Claim store unavailable' }, 503);
  }
  const release = async () => {
    try {
      await releaseSend(db, kvKey);
    } catch (err) {
      console.error(`case-ask-player: claim release failed for #${issue} (retakeable after 10 min):`, err);
    }
  };

  let email: string | null;
  try {
    email = await deps.fetchReporterEmail(issue);
  } catch (err) {
    console.error(`case-ask-player: reporter lookup failed for #${issue}:`, err);
    await release();
    return jsonResponse({ error: 'Reporter lookup failed' }, 502);
  }
  if (!email || !email.includes('@')) {
    await release();
    return jsonResponse({ ok: false, sent: false, reason: 'no-reporter-email' }, 404);
  }

  const html = renderEmailShell({
    headerHtml: renderEmailHeader({
      badge: 'Your bug report',
      title: 'A quick question',
      backgroundColor: '#8B6914',
      badgeBackgroundColor: '#6b5010',
    }),
    bodyHtml: renderEmailPanel({
      label: 'From the Sorting History team',
      contentHtml: `<p style="margin:0;font-size:15px;color:#222222;line-height:1.55;">${escapeHtmlWithBreaks(question)}</p><p style="margin:12px 0 0 0;font-size:13px;color:#555555;line-height:1.5;">Just reply to this email. Thank you for helping us make the game better.</p>`,
      background: '#fafaf8',
      borderColor: '#e5e1d8',
      accentColor: '#8B6914',
    }),
    footerHtml: renderEmailFooter('About your bug report'),
  });
  const result = await sendOwnerEmail(env, {
    to: email,
    subject: 'A quick question about your Sorting History bug report',
    html,
    text: `${question}\n\nJust reply to this email. Thank you for helping us make the game better.`,
  });
  if (!result.ok) {
    await release();
    return jsonResponse({ ok: false, sent: false, error: 'send-failed' }, 502);
  }
  // Sent: the claim becomes permanent (never stale), so even a lost KV record cannot resend.
  try {
    await db.prepare('UPDATE case_send_claims SET claimed_at = ?2 WHERE key = ?1').bind(kvKey, Number.MAX_SAFE_INTEGER).run();
  } catch (err) {
    console.error(`case-ask-player: claim finalize failed for #${issue}:`, err);
  }
  try {
    await env.PIPELINE_KV.put(kvKey, JSON.stringify({ sent_at: new Date().toISOString(), issue }), {
      expirationTtl: CASE_REPORT_KV_TTL_SECONDS,
    });
  } catch (err) {
    console.error(`case-ask-player: put failed after send for #${issue}:`, err);
  }
  return jsonResponse({ ok: true, sent: true });
}
