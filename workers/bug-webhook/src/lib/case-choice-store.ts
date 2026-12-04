// PIPE-SEMI-AUTO-BUG-FIX-001 AC5: the ONE place that keeps case-report choice state.
//
// Why D1, not KV (Codex rounds r1-r7, 2026-12-04): every earlier finding was the same cause:
// KV has no compare-and-set, so each read-check-write (newest email, same choice re-tapped,
// ack vs new tap, one player email) could race. Here every decision is a single SQL statement,
// which D1 runs atomically.
//
// Tables (created on first use):
//   case_report_latest  issue -> the newest report email (outcome, attempt, sent_at). Only moves forward.
//   case_choices        issue -> the current choice (outcome, choice, attempt, at_ms, acked_at). at_ms is the
//                       choice's id for the Mac's ack: strictly increases on every change (Codex r9).
//   case_send_claims    key -> claimed_at, sent_at, latest_recorded; one email per key (an unsent claim
//                       goes stale after 10 min). A sent row is the lasting record of the send, so a
//                       retry repairs a missing newest-email marker without resending (Codex r8).

import type { D1DatabaseLike } from '../bbe';

/** A report email's buttons work for 90 days; after that it is out of date (fail closed). */
export const REPORT_BUTTONS_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const CLAIM_STALE_MS = 10 * 60 * 1000;
const SENT_FOREVER = Number.MAX_SAFE_INTEGER;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS case_report_latest (issue INTEGER PRIMARY KEY, outcome TEXT NOT NULL, attempt INTEGER NOT NULL, sent_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS case_choices (issue INTEGER PRIMARY KEY, outcome TEXT NOT NULL, choice TEXT NOT NULL, attempt INTEGER NOT NULL, at_ms INTEGER NOT NULL, acked_at TEXT)',
  'CREATE TABLE IF NOT EXISTS case_send_claims (key TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL, sent_at TEXT, latest_recorded INTEGER NOT NULL DEFAULT 0)',
];

async function ensureSchema(db: D1DatabaseLike): Promise<void> {
  for (const sql of SCHEMA) await db.prepare(sql).run();
}

function changes(result: unknown): number {
  return (result as { meta?: { changes?: number } })?.meta?.changes ?? 0;
}

function cutoffIso(now: Date): string {
  return new Date(now.getTime() - REPORT_BUTTONS_MAX_AGE_MS).toISOString();
}

/** Marks a sent report email as the newest for its issue. Never moves back: order = (attempt, sent_at). */
export async function recordLatestReport(
  db: D1DatabaseLike,
  issue: number,
  outcome: string,
  attempt: number,
  sentAt: string,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT INTO case_report_latest (issue, outcome, attempt, sent_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(issue) DO UPDATE SET outcome = excluded.outcome, attempt = excluded.attempt, sent_at = excluded.sent_at
       WHERE excluded.attempt > case_report_latest.attempt
          OR (excluded.attempt = case_report_latest.attempt AND excluded.sent_at >= case_report_latest.sent_at)`,
    )
    .bind(issue, outcome, attempt, sentAt)
    .run();
}

export type SaveChoiceResult = 'saved' | 'same' | 'out_of_date';

/**
 * Saves a tapped choice in one statement: only if its email is the current one, and a re-tap of
 * the same choice keeps its first record (same `at`, ack kept). A different choice replaces it
 * and is handed to the Mac again.
 */
export async function saveChoice(
  db: D1DatabaseLike,
  c: { issue: number; outcome: string; choice: string; attempt: number },
  now: Date = new Date(),
): Promise<SaveChoiceResult> {
  await ensureSchema(db);
  const cutoff = cutoffIso(now);
  const res = await db
    .prepare(
      `INSERT INTO case_choices (issue, outcome, choice, attempt, at_ms, acked_at)
       SELECT ?1, ?2, ?3, ?4, ?5, NULL
       WHERE EXISTS (SELECT 1 FROM case_report_latest l
                     WHERE l.issue = ?1 AND l.outcome = ?2 AND l.attempt = ?4 AND l.sent_at > ?6)
       ON CONFLICT(issue) DO UPDATE SET outcome = excluded.outcome, choice = excluded.choice,
         attempt = excluded.attempt, at_ms = MAX(excluded.at_ms, case_choices.at_ms + 1), acked_at = NULL
       WHERE NOT (case_choices.outcome = excluded.outcome AND case_choices.choice = excluded.choice
                  AND case_choices.attempt = excluded.attempt)`,
    )
    .bind(c.issue, c.outcome, c.choice, c.attempt, now.getTime(), cutoff)
    .run();
  if (changes(res) === 1) return 'saved';
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM case_choices ch JOIN case_report_latest l ON l.issue = ch.issue
       WHERE ch.issue = ?1 AND ch.outcome = ?2 AND ch.choice = ?3 AND ch.attempt = ?4
         AND l.outcome = ?2 AND l.attempt = ?4 AND l.sent_at > ?5`,
    )
    .bind(c.issue, c.outcome, c.choice, c.attempt, cutoff)
    .first<{ ok: number }>();
  return row ? 'same' : 'out_of_date';
}

export interface OpenChoice {
  issue: number;
  outcome: string;
  choice: string;
  attempt: number;
  at: string;
}

/** Choices the Mac has not acked, from emails that are still the current one. Oldest first. */
export async function listOpenChoices(db: D1DatabaseLike, now: Date = new Date()): Promise<OpenChoice[]> {
  await ensureSchema(db);
  const res = await db
    .prepare(
      `SELECT ch.issue, ch.outcome, ch.choice, ch.attempt, ch.at_ms FROM case_choices ch
       JOIN case_report_latest l ON l.issue = ch.issue AND l.outcome = ch.outcome AND l.attempt = ch.attempt
       WHERE ch.acked_at IS NULL AND l.sent_at > ?1
       ORDER BY ch.at_ms`,
    )
    .bind(cutoffIso(now))
    .all<Omit<OpenChoice, 'at'> & { at_ms: number }>();
  return (res.results ?? []).map((r) => ({
    issue: Number(r.issue),
    outcome: String(r.outcome),
    choice: String(r.choice),
    attempt: Number(r.attempt),
    at: new Date(Number(r.at_ms)).toISOString(),
  }));
}

export type AckResult = 'acked' | 'already' | 'newer-choice' | 'not-found';

/** Acks exactly the choice with this `at`; a newer tap (other `at`) stays open. */
export async function ackChoice(db: D1DatabaseLike, issue: number, at: string, now: Date = new Date()): Promise<AckResult> {
  await ensureSchema(db);
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return 'not-found';
  const res = await db
    .prepare('UPDATE case_choices SET acked_at = ?3 WHERE issue = ?1 AND at_ms = ?2 AND acked_at IS NULL')
    .bind(issue, atMs, now.toISOString())
    .run();
  if (changes(res) === 1) return 'acked';
  const row = await db
    .prepare('SELECT at_ms, acked_at FROM case_choices WHERE issue = ?1')
    .bind(issue)
    .first<{ at_ms: number; acked_at: string | null }>();
  if (!row) return 'not-found';
  if (Number(row.at_ms) !== atMs) return 'newer-choice';
  return 'already';
}

/** Claims the right to send the email for `key`. False = already sent, or another send is in progress. */
export async function claimSend(db: D1DatabaseLike, key: string, nowMs: number = Date.now()): Promise<boolean> {
  await ensureSchema(db);
  const res = await db
    .prepare(
      `INSERT INTO case_send_claims (key, claimed_at) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET claimed_at = excluded.claimed_at WHERE case_send_claims.claimed_at < ?3`,
    )
    .bind(key, nowMs, nowMs - CLAIM_STALE_MS)
    .run();
  return changes(res) === 1;
}

/** Sent: the claim never goes stale, so the email is never sent again; sent_at is kept for repairs. */
export async function finalizeSend(db: D1DatabaseLike, key: string, sentAt: string = new Date().toISOString()): Promise<void> {
  await db
    .prepare('UPDATE case_send_claims SET claimed_at = ?2, sent_at = ?3 WHERE key = ?1')
    .bind(key, SENT_FOREVER, sentAt)
    .run();
}

/** The newest-email marker for this send is saved. */
export async function markLatestRecorded(db: D1DatabaseLike, key: string): Promise<void> {
  await db.prepare('UPDATE case_send_claims SET latest_recorded = 1 WHERE key = ?1').bind(key).run();
}

export interface SendRecord {
  sent_at: string | null;
  latest_recorded: boolean;
}
/** The send row for `key`, or null. sent_at null = a send is in progress (or died; stale after 10 min). */
export async function getSend(db: D1DatabaseLike, key: string): Promise<SendRecord | null> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT sent_at, latest_recorded FROM case_send_claims WHERE key = ?1')
    .bind(key)
    .first<{ sent_at: string | null; latest_recorded: number }>();
  return row ? { sent_at: row.sent_at ?? null, latest_recorded: Number(row.latest_recorded) === 1 } : null;
}

/** Send failed: free the claim so a retry can send. */
export async function releaseSend(db: D1DatabaseLike, key: string): Promise<void> {
  await db.prepare('DELETE FROM case_send_claims WHERE key = ?1').bind(key).run();
}
