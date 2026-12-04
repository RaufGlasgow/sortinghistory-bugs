import { escapeHtml } from './html-escape';
import {
  GITHUB_ISSUES_BASE_URL,
  GITHUB_REPO_BASE_URL,
  escapeHtmlWithBreaks,
  renderEmailButton,
  renderEmailFooter,
  renderEmailHeader,
  renderEmailPanel,
  renderEmailShell,
} from './email-layout';
import { sendOwnerEmail, type SendOwnerEmailEnv } from './send-owner-email';
import { buildChoiceLinks, type CaseChoiceLink } from './case-choice';
import { claimSend, finalizeSend, getSend, markLatestRecorded, recordLatestReport, releaseSend } from './case-choice-store';
import type { D1DatabaseLike } from '../bbe';

export const CASE_REPORT_OUTCOMES = [
  'fix_ready',
  'change_ready',
  'needs_person',
  'not_a_bug',
  'feature_wish',
  'needs_info',
  'duplicate',
  'failed',
] as const;

export type CaseReportOutcome = (typeof CASE_REPORT_OUTCOMES)[number];

export interface CaseReportTestsObject {
  status?: string | null;
  exit_code?: number | null;
  executed?: number | null;
  failed?: number | null;
  passed?: number | null;
  log?: string | null;
}

export interface CaseReportPayload {
  issue: number;
  title?: string | null;
  reporter_words?: string | null;
  device_line?: string | null;
  outcome: CaseReportOutcome;
  duplicate_of?: number | null;
  text_line?: string | null;
  summary_plain?: string | null;
  cause_plain?: string | null;
  fix_plain?: string | null;
  cause_files?: string[] | null;
  branch?: string | null;
  commit?: string | null;
  rounds?: number | null;
  tests?: string | CaseReportTestsObject | null;
  open_findings?: string[] | null;
  reply_draft?: string | null;
  issue_url: string;
  attempt?: number | null; // AC5.7: >1 after "Fix or change it anyway" reruns the case
}

export interface CaseReportEmail {
  subject: string;
  html: string;
  text: string;
}

export interface CaseReportValidationError {
  field: string;
  message: string;
}

export type CaseReportValidationResult =
  | { valid: true; data: CaseReportPayload }
  | { valid: false; errors: CaseReportValidationError[] };

export interface CaseReportEnv extends SendOwnerEmailEnv {
  CASE_REPORT_TOKEN?: string;
  CASE_CHOICE_SECRET?: string; // AC5.1: signs the choice buttons; unset = no buttons
  PIPELINE_KV: KVNamespace;
  BBE_DB?: D1DatabaseLike; // newest-email marker + send claim (case-choice-store.ts)
}

export const CASE_REPORT_MAX_BODY_BYTES = 64 * 1024; // 64 KB
export const CASE_REPORT_KV_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days

const GITHUB_ISSUES_PREFIX = `${GITHUB_ISSUES_BASE_URL}/`;
const GITHUB_TREE_PREFIX = `${GITHUB_REPO_BASE_URL}/tree/`;
const ISSUE_PATH_REGEX = /^\/RaufGlasgow\/Sorting-History\/issues\/[0-9]+$/;
const BRANCH_REGEX = /^bugfix\/[0-9]+$/;
const OUTCOME_SET = new Set<string>(CASE_REPORT_OUTCOMES);

const PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const JSON_HEADERS = {
  'Content-Type': 'application/json',
};

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

function isOptionalNullableStringArray(value: unknown): value is string[] | null | undefined {
  if (value === undefined || value === null) return true;
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isValidIssueUrl(value: string): boolean {
  if (!value.startsWith(GITHUB_ISSUES_PREFIX) || /[\s\u0000-\u001F]/.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.origin === 'https://github.com' && ISSUE_PATH_REGEX.test(parsed.pathname);
  } catch {
    return false;
  }
}

function validateTestsField(
  value: unknown,
  errors: CaseReportValidationError[],
): string | CaseReportTestsObject | null | undefined {
  if (value === undefined || value === null) {
    return value as null | undefined;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    errors.push({ field: 'tests', message: 'tests must be a string or object' });
    return undefined;
  }

  const obj = value as Record<string, unknown>;
  if (!isOptionalNullableString(obj.status)) {
    errors.push({ field: 'tests.status', message: 'tests.status must be a string' });
  }
  if (obj.exit_code !== undefined && obj.exit_code !== null && (typeof obj.exit_code !== 'number' || !Number.isInteger(obj.exit_code))) {
    errors.push({ field: 'tests.exit_code', message: 'tests.exit_code must be an integer' });
  }
  if (obj.executed !== undefined && obj.executed !== null && !isNonNegativeInt(obj.executed)) {
    errors.push({ field: 'tests.executed', message: 'tests.executed must be a non-negative integer' });
  }
  if (obj.failed !== undefined && obj.failed !== null && !isNonNegativeInt(obj.failed)) {
    errors.push({ field: 'tests.failed', message: 'tests.failed must be a non-negative integer' });
  }
  if (obj.passed !== undefined && obj.passed !== null && !isNonNegativeInt(obj.passed)) {
    errors.push({ field: 'tests.passed', message: 'tests.passed must be a non-negative integer' });
  }
  if (!isOptionalNullableString(obj.log)) {
    errors.push({ field: 'tests.log', message: 'tests.log must be a string' });
  }

  return {
    status: (obj.status as string | null | undefined) ?? null,
    exit_code: (obj.exit_code as number | null | undefined) ?? null,
    executed: (obj.executed as number | null | undefined) ?? null,
    failed: (obj.failed as number | null | undefined) ?? null,
    passed: (obj.passed as number | null | undefined) ?? null,
    log: (obj.log as string | null | undefined) ?? null,
  };
}

export function validateCaseReport(data: unknown): CaseReportValidationResult {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      valid: false,
      errors: [{ field: 'body', message: 'Request body must be a JSON object' }],
    };
  }

  const raw = data as Record<string, unknown>;
  const errors: CaseReportValidationError[] = [];

  if (!isPositiveInt(raw.issue)) {
    errors.push({ field: 'issue', message: 'issue must be a positive integer' });
  }

  if (typeof raw.outcome !== 'string' || !OUTCOME_SET.has(raw.outcome)) {
    errors.push({
      field: 'outcome',
      message: `outcome must be one of: ${CASE_REPORT_OUTCOMES.join(', ')}`,
    });
  }

  if (typeof raw.issue_url !== 'string' || !isValidIssueUrl(raw.issue_url)) {
    errors.push({
      field: 'issue_url',
      message: `issue_url must start with ${GITHUB_ISSUES_PREFIX} followed by an issue number`,
    });
  }

  const stringFields = [
    'title',
    'reporter_words',
    'device_line',
    'text_line',
    'summary_plain',
    'cause_plain',
    'fix_plain',
    'commit',
    'reply_draft',
  ] as const;

  for (const field of stringFields) {
    if (!isOptionalNullableString(raw[field])) {
      errors.push({ field, message: `${field} must be a string` });
    }
  }

  if (raw.duplicate_of !== undefined && raw.duplicate_of !== null && !isPositiveInt(raw.duplicate_of)) {
    errors.push({ field: 'duplicate_of', message: 'duplicate_of must be a positive integer or null' });
  }

  if (raw.rounds !== undefined && raw.rounds !== null && !isNonNegativeInt(raw.rounds)) {
    errors.push({ field: 'rounds', message: 'rounds must be a non-negative integer or null' });
  }

  if (!isOptionalNullableStringArray(raw.cause_files)) {
    errors.push({ field: 'cause_files', message: 'cause_files must be an array of strings' });
  }

  if (!isOptionalNullableStringArray(raw.open_findings)) {
    errors.push({ field: 'open_findings', message: 'open_findings must be an array of strings' });
  }

  if (raw.attempt !== undefined && raw.attempt !== null && !isPositiveInt(raw.attempt)) {
    errors.push({ field: 'attempt', message: 'attempt must be a positive integer' });
  }

  if (raw.branch !== undefined && raw.branch !== null) {
    if (typeof raw.branch !== 'string') {
      errors.push({ field: 'branch', message: 'branch must be a string' });
    } else if (raw.branch.length > 0 && !BRANCH_REGEX.test(raw.branch)) {
      errors.push({ field: 'branch', message: 'branch must match ^bugfix/[0-9]+$' });
    }
  }

  const normalizedTests = validateTestsField(raw.tests, errors);

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    data: {
      issue: raw.issue as number,
      title: (raw.title as string | null | undefined) ?? null,
      reporter_words: (raw.reporter_words as string | null | undefined) ?? null,
      device_line: (raw.device_line as string | null | undefined) ?? null,
      outcome: raw.outcome as CaseReportOutcome,
      duplicate_of: (raw.duplicate_of as number | null | undefined) ?? null,
      text_line: (raw.text_line as string | null | undefined) ?? null,
      summary_plain: (raw.summary_plain as string | null | undefined) ?? null,
      cause_plain: (raw.cause_plain as string | null | undefined) ?? null,
      fix_plain: (raw.fix_plain as string | null | undefined) ?? null,
      cause_files: (raw.cause_files as string[] | null | undefined) ?? null,
      branch: typeof raw.branch === 'string' && raw.branch.length > 0 ? raw.branch : null,
      commit: (raw.commit as string | null | undefined) ?? null,
      rounds: (raw.rounds as number | null | undefined) ?? null,
      tests: normalizedTests ?? null,
      open_findings: (raw.open_findings as string[] | null | undefined) ?? null,
      reply_draft: (raw.reply_draft as string | null | undefined) ?? null,
      issue_url: raw.issue_url as string,
      attempt: isPositiveInt(raw.attempt) ? raw.attempt : null,
    },
  };
}

function isReadyOutcome(outcome: CaseReportOutcome): boolean {
  return outcome === 'fix_ready' || outcome === 'change_ready';
}

export function formatOutcomeWord(outcome: CaseReportOutcome, duplicateOf?: number | null): string {
  switch (outcome) {
    case 'fix_ready':
      return 'Fix ready to test';
    case 'change_ready':
      return 'Change ready to test';
    case 'needs_person':
      return 'Needs a person';
    case 'not_a_bug':
      return 'Not a bug';
    case 'feature_wish':
      return 'Feature wish';
    case 'needs_info':
      return 'Need more info';
    case 'duplicate':
      return duplicateOf ? `Same as #${duplicateOf}` : 'Duplicate';
    case 'failed':
      return 'Could not work it out';
  }
}

function outcomePlainSentence(outcome: CaseReportOutcome, duplicateOf?: number | null): string {
  switch (outcome) {
    case 'fix_ready':
      return 'A fix is built, tested, and ready for you to check.';
    case 'change_ready':
      return 'The change you asked for is built, tested, and ready for you to check.';
    case 'needs_person':
      return 'This report needs a person to look into it before anything changes.';
    case 'not_a_bug':
      return 'No code change needed — the app is working as designed.';
    case 'feature_wish':
      return 'This looks like a feature request rather than a bug, so no fix was built.';
    case 'needs_info':
      return 'We need a bit more detail from the player before changing anything.';
    case 'duplicate':
      return duplicateOf
        ? `This looks like the same issue as #${duplicateOf}, so no separate fix was built.`
        : 'This looks like a duplicate of an earlier report, so no separate fix was built.';
    case 'failed':
      return 'The automatic check could not finish this report.';
  }
}

interface OutcomeTheme {
  headerBg: string;
  badgeBg: string;
  didBg: string;
  didBorder: string;
  didAccent: string;
}

function getOutcomeTheme(outcome: CaseReportOutcome): OutcomeTheme {
  switch (outcome) {
    case 'fix_ready':
    case 'change_ready':
      return {
        headerBg: '#166534',
        badgeBg: '#14532d',
        didBg: '#f0fdf4',
        didBorder: '#bbf7d0',
        didAccent: '#15803d',
      };
    case 'needs_person':
      return {
        headerBg: '#9a3412',
        badgeBg: '#7c2d12',
        didBg: '#fff7ed',
        didBorder: '#fed7aa',
        didAccent: '#c2410c',
      };
    case 'failed':
      return {
        headerBg: '#b91c1c',
        badgeBg: '#7f1d1d',
        didBg: '#fef2f2',
        didBorder: '#fecaca',
        didAccent: '#b91c1c',
      };
    default:
      return {
        headerBg: '#8B6914',
        badgeBg: '#6b5010',
        didBg: '#f0f7ff',
        didBorder: '#bfdbfe',
        didAccent: '#1d4ed8',
      };
  }
}

function cleanSingleLine(value?: string | null): string {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function truncateAtWord(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const head = chars.slice(0, maxChars);
  const lastSpace = head.lastIndexOf(' ');
  if (lastSpace > 0) {
    const trimmed = head.slice(0, lastSpace).join('').replace(/[\p{P}\s]+$/u, '');
    return `${trimmed || head.join('')}…`;
  }
  return `${head.join('')}…`;
}

export function formatTestsPlain(tests: CaseReportPayload['tests']): string | null {
  if (tests === null || tests === undefined) {
    return null;
  }
  if (typeof tests === 'string') {
    const cleaned = tests.trim();
    return cleaned || null;
  }

  const { status, executed, failed, passed } = tests;
  if (typeof executed === 'number' && typeof failed === 'number') {
    if (executed === 0) {
      return status === 'fail' ? 'Tests failed before running' : 'No tests run';
    }
    if (failed === 0 && (status === 'pass' || !status)) {
      return `All ${executed} tests passed`;
    }
    const passedCount = Math.max(0, executed - failed);
    return `${passedCount} of ${executed} tests passed (${failed} failed)`;
  }

  if (typeof passed === 'number' && typeof failed === 'number') {
    if (failed === 0) {
      return `All ${passed} tests passed`;
    }
    return `${passed} tests passed, ${failed} failed`;
  }

  if (typeof executed === 'number' && executed > 0) {
    return status === 'fail'
      ? `${executed} tests run (failed)`
      : `${executed} tests run`;
  }

  if (status === 'pass') return 'All tests passed';
  if (status === 'fail') return 'Tests failed';
  const cleanedStatus = status?.trim();
  return cleanedStatus || null;
}

export function buildCaseReportEmail(
  payload: CaseReportPayload,
  choiceLinks: CaseChoiceLink[] = [],
): CaseReportEmail {
  const outcomeWord = formatOutcomeWord(payload.outcome, payload.duplicate_of);
  const theme = getOutcomeTheme(payload.outcome);

  const explicitTextLine = cleanSingleLine(payload.text_line);
  const fallbackLine =
    explicitTextLine ||
    truncateAtWord(cleanSingleLine(payload.summary_plain), 90) ||
    truncateAtWord(cleanSingleLine(payload.title).replace(/^(?:\[[^\]]*\]\s*)+/, '').trim(), 90);

  const subject = fallbackLine
    ? `Bug #${payload.issue}: ${outcomeWord} - ${fallbackLine}`
    : `Bug #${payload.issue}: ${outcomeWord}`;

  const reporterWords = (payload.reporter_words || '').trim()
    || (payload.title || '').trim()
    || 'No message written by the player.';
  const deviceLine = cleanSingleLine(payload.device_line) || 'Not sent';
  const summaryPlain = (payload.summary_plain || '').trim();
  const causePlain = (payload.cause_plain || '').trim();
  const fixPlain = (payload.fix_plain || '').trim();
  const causeFiles = (payload.cause_files || []).map((f) => f.trim()).filter(Boolean);
  const openFindings = (payload.open_findings || []).map((f) => f.trim()).filter(Boolean);
  const replyDraft = (payload.reply_draft || '').trim();
  const testsPlain = formatTestsPlain(payload.tests);
  const rounds = typeof payload.rounds === 'number' && payload.rounds > 0 ? payload.rounds : null;
  const branchUrl =
    isReadyOutcome(payload.outcome) && payload.branch
      ? `${GITHUB_TREE_PREFIX}${payload.branch}`
      : null;

  // 1. Header
  const headerHtml = renderEmailHeader({
    badge: outcomeWord,
    title: `Bug #${payload.issue}`,
    subtitle: explicitTextLine || undefined,
    backgroundColor: theme.headerBg,
    badgeBackgroundColor: theme.badgeBg,
  });

  // 2. "What the player said" panel
  const playerPanelHtml = renderEmailPanel({
    label: 'What the player said',
    contentHtml: `<p style="margin:0;font-size:15px;color:#222222;line-height:1.5;">${escapeHtmlWithBreaks(reporterWords)}</p>`,
    background: '#fafaf8',
    borderColor: '#e5e1d8',
    accentColor: '#8B6914',
  });

  // 3. Device in one line
  const deviceBarHtml = `<p style="margin:0 0 16px 0;padding:8px 12px;background:#f5f0e8;border:1px solid #e5e1d8;border-radius:6px;font-size:13px;color:#555555;line-height:1.4;"><strong style="color:#333333;">Device:</strong> ${escapeHtml(deviceLine)}</p>`;

  // 4. "What we found" panel
  const foundPartsHtml: string[] = [];
  if (causePlain) {
    foundPartsHtml.push(
      `<p style="margin:0;font-size:14px;color:#222222;line-height:1.55;">${escapeHtmlWithBreaks(causePlain)}</p>`,
    );
  }
  if (summaryPlain && summaryPlain !== causePlain) {
    const marginTop = foundPartsHtml.length > 0 ? '10px' : '0';
    foundPartsHtml.push(
      `<p style="margin:${marginTop} 0 0 0;font-size:14px;color:#444444;line-height:1.5;">${escapeHtmlWithBreaks(summaryPlain)}</p>`,
    );
  }
  if (foundPartsHtml.length === 0) {
    foundPartsHtml.push(
      '<p style="margin:0;font-size:14px;color:#444444;line-height:1.5;">We could not work out the cause automatically.</p>',
    );
  }
  if (causeFiles.length > 0) {
    foundPartsHtml.push(
      `<p style="margin:10px 0 0 0;font-size:12px;color:#666666;line-height:1.4;"><strong>Places checked:</strong> ${causeFiles.map((f) => escapeHtml(f)).join(', ')}</p>`,
    );
  }

  const foundPanelHtml = renderEmailPanel({
    label: 'What we found',
    contentHtml: foundPartsHtml.join('\n        '),
    background: '#fefce8',
    borderColor: '#fde68a',
    accentColor: '#ca8a04',
    labelColor: '#a16207',
  });

  // 5. "What we did" panel
  const didPartsHtml: string[] = [
    `<p style="margin:0;font-size:14px;color:#222222;font-weight:600;line-height:1.5;">${escapeHtml(outcomePlainSentence(payload.outcome, payload.duplicate_of))}</p>`,
  ];

  if (fixPlain && (isReadyOutcome(payload.outcome) || payload.outcome === 'needs_person')) {
    didPartsHtml.push(
      `<p style="margin:8px 0 0 0;font-size:14px;color:#333333;line-height:1.5;">${escapeHtmlWithBreaks(fixPlain)}</p>`,
    );
  }

  const detailItems: string[] = [];
  if (testsPlain) {
    detailItems.push(`<strong>Tests:</strong> ${escapeHtml(testsPlain)}`);
  }
  if (rounds !== null) {
    detailItems.push(`<strong>Attempts:</strong> ${rounds} ${rounds === 1 ? 'round' : 'rounds'}`);
  }
  if (branchUrl && payload.branch) {
    detailItems.push(
      `<strong>Fix branch:</strong> <a href="${escapeHtml(branchUrl)}" style="color:${theme.didAccent};font-weight:600;text-decoration:underline;">${escapeHtml(payload.branch)}</a>`,
    );
  }
  if (detailItems.length > 0) {
    didPartsHtml.push(
      `<p style="margin:10px 0 0 0;font-size:13px;color:#444444;line-height:1.6;">${detailItems.join('<br>')}</p>`,
    );
  }

  if (payload.outcome === 'needs_person' && openFindings.length > 0) {
    const itemsHtml = openFindings
      .map((item) => `<li style="margin:0 0 4px 0;">${escapeHtml(item)}</li>`)
      .join('');
    didPartsHtml.push(
      `<p style="margin:10px 0 4px 0;font-size:13px;color:#333333;font-weight:600;">Still to check:</p><ul style="margin:0;padding-left:18px;font-size:13px;color:#444444;line-height:1.5;">${itemsHtml}</ul>`,
    );
  }

  const didPanelHtml = renderEmailPanel({
    label: 'What we did',
    contentHtml: didPartsHtml.join('\n        '),
    background: theme.didBg,
    borderColor: theme.didBorder,
    accentColor: theme.didAccent,
  });

  // 6. "Suggested reply" panel
  const replyContentHtml = replyDraft
    ? `<p style="margin:0;font-size:14px;color:#222222;line-height:1.55;">${escapeHtmlWithBreaks(replyDraft)}</p>`
    : '<p style="margin:0;font-size:14px;color:#666666;line-height:1.5;">No reply drafted.</p>';

  const replyPanelHtml = renderEmailPanel({
    label: 'Suggested reply',
    contentHtml: replyContentHtml,
    background: '#f8fafc',
    borderColor: '#cbd5e1',
    accentColor: '#475569',
  });

  // 7. AC5.1 choice buttons (when signed links exist), then "Open the report"
  const choiceHtml = choiceLinks.length > 0
    ? `<p style="margin:0 0 8px 0;font-size:14px;color:#222222;font-weight:600;text-align:center;">Your choice</p>`
      + choiceLinks
        .map((link) => renderEmailButton({
          href: link.href,
          label: link.label,
          background: link.primary ? '#166534' : '#64748b',
        }))
        .join('\n      ')
    : '';
  const buttonHtml = renderEmailButton({
    href: payload.issue_url,
    label: 'Open the report',
    background: '#8B6914',
  });

  // 8. Footer
  const footerHtml = renderEmailFooter('Bug check summary');

  const html = renderEmailShell({
    headerHtml,
    bodyHtml: [
      playerPanelHtml,
      deviceBarHtml,
      foundPanelHtml,
      didPanelHtml,
      replyPanelHtml,
      ...(choiceHtml ? [choiceHtml] : []),
      buttonHtml,
    ].join('\n      '),
    footerHtml,
  });

  // Plain-text fallback
  const textLines: string[] = [
    `Bug #${payload.issue} — ${outcomeWord}`,
    ...(explicitTextLine ? [explicitTextLine] : []),
    '',
    'WHAT THE PLAYER SAID',
    reporterWords,
    '',
    `Device: ${deviceLine}`,
    '',
    'WHAT WE FOUND',
  ];
  if (causePlain) textLines.push(causePlain);
  if (summaryPlain && summaryPlain !== causePlain) textLines.push(summaryPlain);
  if (!causePlain && !summaryPlain) textLines.push('We could not work out the cause automatically.');
  if (causeFiles.length > 0) textLines.push(`Places checked: ${causeFiles.join(', ')}`);

  textLines.push('', 'WHAT WE DID', outcomePlainSentence(payload.outcome, payload.duplicate_of));
  if (fixPlain && (isReadyOutcome(payload.outcome) || payload.outcome === 'needs_person')) {
    textLines.push(fixPlain);
  }
  if (testsPlain) textLines.push(`Tests: ${testsPlain}`);
  if (rounds !== null) textLines.push(`Attempts: ${rounds} ${rounds === 1 ? 'round' : 'rounds'}`);
  if (branchUrl && payload.branch) textLines.push(`Fix branch: ${branchUrl}`);
  if (payload.outcome === 'needs_person' && openFindings.length > 0) {
    textLines.push('Still to check:');
    for (const finding of openFindings) {
      textLines.push(`- ${finding}`);
    }
  }

  textLines.push('', 'SUGGESTED REPLY', replyDraft || 'No reply drafted.');
  if (choiceLinks.length > 0) {
    textLines.push('', 'YOUR CHOICE');
    for (const link of choiceLinks) {
      textLines.push(`${link.label}: ${link.href}`);
    }
  }
  textLines.push('', `Open the report: ${payload.issue_url}`);

  return {
    subject,
    html,
    text: textLines.join('\n'),
  };
}

/**
 * Constant-time string comparison using SHA-256 digests so neither content nor
 * secret length leaks through early returns.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

export async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ tooLarge: true } | { tooLarge: false; text: string }> {
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { tooLarge: true };
    }
  }

  if (!request.body) {
    return { tooLarge: false, text: '' };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder('utf-8').decode(combined);
  return { tooLarge: false, text };
}

/**
 * Shared bearer check for the Mac-facing endpoints (case-report, case-choices,
 * case-ask-player). Returns a 503/401 response, or null when authorized.
 */
export async function authorizeCaseReportBearer(
  request: Request,
  env: { CASE_REPORT_TOKEN?: string },
): Promise<Response | null> {
  if (!env.CASE_REPORT_TOKEN || !env.CASE_REPORT_TOKEN.trim()) {
    return new Response(JSON.stringify({ error: 'Case report endpoint not configured' }), {
      status: 503,
      headers: JSON_HEADERS,
    });
  }
  const authHeader = request.headers.get('Authorization') || '';
  const bearerMatch = /^Bearer[ \t]+(.+)$/i.exec(authHeader.trim());
  if (!bearerMatch || !(await timingSafeEqualStrings(bearerMatch[1], env.CASE_REPORT_TOKEN))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: JSON_HEADERS,
    });
  }
  return null;
}

export async function handleCaseReportRequest(
  request: Request,
  env: CaseReportEnv,
  url: URL,
): Promise<Response> {
  // 1-2. Token configured (else 503) and bearer matches (else 401)
  const denied = await authorizeCaseReportBearer(request, env);
  if (denied) return denied;

  // 3. Enforce 64 KB body size limit before JSON parsing
  const bodyRead = await readBodyWithLimit(request, CASE_REPORT_MAX_BODY_BYTES);
  if (bodyRead.tooLarge) {
    return new Response(JSON.stringify({ error: 'Request body exceeds 64 KB limit' }), {
      status: 413,
      headers: JSON_HEADERS,
    });
  }

  // 4. Parse and validate JSON body
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyRead.text);
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON in request body' }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  const validation = validateCaseReport(parsed);
  if (!validation.valid) {
    return new Response(
      JSON.stringify({ error: 'Validation failed', details: validation.errors }),
      {
        status: 400,
        headers: JSON_HEADERS,
      },
    );
  }

  const payload = validation.data;
  const attempt = payload.attempt && payload.attempt > 1 ? payload.attempt : 1;
  const choiceLinks = await buildChoiceLinks(env, url.origin, payload.issue, payload.outcome, attempt);
  const email = buildCaseReportEmail(payload, choiceLinks);

  // 5. Preview mode: return rendered HTML without sending or touching KV
  if (url.searchParams.get('preview') === '1') {
    return new Response(email.html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': PREVIEW_CSP,
      },
    });
  }

  // 6. Idempotency check in PIPELINE_KV
  const attemptSuffix = payload.attempt && payload.attempt > 1 ? `:a${payload.attempt}` : '';
  const kvKey = `case-report:${payload.issue}:${payload.outcome}${attemptSuffix}`;
  let existing: string | null;
  try {
    existing = await env.PIPELINE_KV.get(kvKey);
  } catch (err) {
    console.error(`case-report: PIPELINE_KV.get failed for ${kvKey}:`, err);
    return new Response(
      JSON.stringify({ ok: false, sent: false, error: 'Idempotency store unavailable' }),
      {
        status: 503,
        headers: JSON_HEADERS,
      },
    );
  }
  if (existing !== null) {
    // Codex r3 P2: an earlier send whose latest-report marker failed is repaired here (no second email).
    let record: { latest_recorded?: boolean; sent_at?: string } | null = null;
    try {
      record = JSON.parse(existing) as { latest_recorded?: boolean; sent_at?: string };
    } catch {
      record = null;
    }
    if (record && record.latest_recorded === false) {
      try {
        if (!env.BBE_DB) throw new Error('BBE_DB not bound');
        await recordLatestReport(env.BBE_DB, payload.issue, payload.outcome, attempt, record.sent_at ?? '');
        await env.PIPELINE_KV.put(kvKey, JSON.stringify({ ...record, latest_recorded: true }), {
          expirationTtl: CASE_REPORT_KV_TTL_SECONDS,
        });
      } catch (err) {
        console.error(`case-report: latest-report repair failed for #${payload.issue}:`, err);
        return new Response(
          JSON.stringify({ ok: false, sent: false, duplicate: true, error: 'Latest-report marker not saved; retry' }),
          { status: 503, headers: JSON_HEADERS },
        );
      }
    }
    return new Response(
      JSON.stringify({
        ok: true,
        sent: false,
        duplicate: true,
        key: kvKey,
        subject: email.subject,
      }),
      {
        status: 200,
        headers: JSON_HEADERS,
      },
    );
  }

  // 7. One send per key even when two requests overlap (atomic D1 claim; KV has no compare-and-set).
  if (!env.BBE_DB) {
    return new Response(JSON.stringify({ ok: false, sent: false, error: 'Choice store unavailable' }), {
      status: 503,
      headers: JSON_HEADERS,
    });
  }
  const db = env.BBE_DB;
  try {
    if (!(await claimSend(db, kvKey))) {
      // Codex r8 P2: already sent (D1 is the lasting record even when the KV record was lost):
      // repair the newest-email marker if needed and answer duplicate, never 503 forever.
      const sent = await getSend(db, kvKey);
      if (sent?.sent_at) {
        if (!sent.latest_recorded) {
          await recordLatestReport(db, payload.issue, payload.outcome, attempt, sent.sent_at);
          await markLatestRecorded(db, kvKey);
        }
        return new Response(
          JSON.stringify({ ok: true, sent: false, duplicate: true, key: kvKey, subject: email.subject }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response(
        JSON.stringify({ ok: false, sent: false, duplicate: true, error: 'Another send is in progress; retry' }),
        { status: 503, headers: JSON_HEADERS },
      );
    }
  } catch (err) {
    console.error(`case-report: claim failed for ${kvKey}:`, err);
    return new Response(JSON.stringify({ ok: false, sent: false, error: 'Choice store unavailable' }), {
      status: 503,
      headers: JSON_HEADERS,
    });
  }

  // Send via Resend (shared helper)
  const sendResult = await sendOwnerEmail(env, {
    to: env.OWNER_EMAIL,
    subject: email.subject,
    html: email.html,
    text: email.text,
  });

  if (!sendResult.ok) {
    try {
      await releaseSend(db, kvKey);
    } catch (err) {
      console.error(`case-report: claim release failed for ${kvKey} (retakeable after 10 min):`, err);
    }
    const status =
      sendResult.error === 'no-api-key' || sendResult.error === 'no-recipient' ? 503 : 502;
    return new Response(
      JSON.stringify({
        ok: false,
        sent: false,
        error: sendResult.error || 'Email send failed',
      }),
      {
        status,
        headers: JSON_HEADERS,
      },
    );
  }

  // 8. Record idempotency key ONLY after a successful send (90-day TTL).
  // The latest-report marker makes this email's buttons valid; if it fails, the record says so,
  // the caller gets 503 and its retry repairs the marker on the duplicate path above.
  let latestRecorded = true;
  const sentAt = new Date().toISOString();
  try {
    await finalizeSend(db, kvKey, sentAt);
  } catch (err) {
    console.error(`case-report: claim finalize failed for ${kvKey}:`, err);
  }
  try {
    await recordLatestReport(db, payload.issue, payload.outcome, attempt, sentAt);
    await markLatestRecorded(db, kvKey);
  } catch (err) {
    latestRecorded = false;
    console.error(`case-report: latest-report write failed for #${payload.issue}:`, err);
  }
  try {
    await env.PIPELINE_KV.put(
      kvKey,
      JSON.stringify({
        sent_at: sentAt,
        issue: payload.issue,
        outcome: payload.outcome,
        subject: email.subject,
        latest_recorded: latestRecorded,
      }),
      { expirationTtl: CASE_REPORT_KV_TTL_SECONDS },
    );
  } catch (err) {
    console.error(`case-report: PIPELINE_KV.put failed after send for ${kvKey}:`, err);
  }
  if (!latestRecorded) {
    return new Response(
      JSON.stringify({ ok: false, sent: true, duplicate: false, key: kvKey, error: 'Email sent but its buttons are not active yet; retry' }),
      { status: 503, headers: JSON_HEADERS },
    );
  }

  return new Response(
    JSON.stringify({
      ok: true,
      sent: true,
      duplicate: false,
      key: kvKey,
      subject: email.subject,
    }),
    {
      status: 200,
      headers: JSON_HEADERS,
    },
  );
}
