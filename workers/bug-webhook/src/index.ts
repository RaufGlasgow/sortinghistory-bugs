/**
 * Bug Webhook - Cloudflare Worker
 *
 * Receives bug reports from Sorting History app and creates GitHub Issues.
 * Also handles BBE reward triggers via GitHub webhook (/api/commands),
 * case-report/case-choice Mac pipeline endpoints, and /api/pipeline/health.
 *
 * BUG-002: Webhook to GitHub Issue
 */

import { truncateDescription } from './utils';
import { escapeHtml } from './lib/html-escape';
import { sendOwnerEmail } from './lib/send-owner-email';
import { buildOwnerNotifyEmail } from './lib/owner-notify-email';
import { handleCaseReportRequest } from './lib/case-report-email';
import {
  handleCaseAskPlayer,
  handleCaseChoicePage,
  handleCaseChoicesAck,
  handleCaseChoicesList,
} from './lib/case-choice';
import {
  initSchemaAndImport as bbeInitSchemaAndImport,
  dispatchReward as bbeDispatchReward,
  fetchReporterEmailFromIssue as bbeFetchReporterEmail,
  handleManualSend as bbeHandleManualSend,
  invalidateAvailableCodes as bbeInvalidateAvailableCodes,
  runInventoryAlertCheck as bbeRunInventoryAlertCheck,
  runWeeklyDigest as bbeRunWeeklyDigest,
  getInventoryStatus as bbeGetInventoryStatus,
  type BBEEnv,
  type D1DatabaseLike,
} from './bbe';

interface Env {
  GITHUB_TOKEN: string;      // PAT for private repo issues (Sorting-History)
  GITHUB_REPO: string;       // "RaufGlasgow/Sorting-History"
  BUGS_REPO_PAT: string;     // PAT for scheduled digest cron fallback
  BUGS_REPO: string;         // "RaufGlasgow/sortinghistory-bugs"
  WEBHOOK_SECRET: string;    // HMAC secret for GitHub webhook signature validation
  SCREENSHOTS_BUCKET: R2Bucket;
  PIPELINE_KV: KVNamespace;  // KV namespace for dedup, case-report/choice, and digest health
  RESEND_API_KEY: string;    // FR-160: Resend API key for thank-you and owner emails
  OWNER_EMAIL: string;       // Story 5.2: Owner email for bug notifications and digest alerts
  CASE_REPORT_TOKEN?: string;  // PIPE-SEMI-AUTO-BUG-FIX-001 AC4.6: Bearer token for POST /api/case-report
  CASE_CHOICE_SECRET?: string; // PIPE-SEMI-AUTO-BUG-FIX-001 AC5.1: HMAC secret for email choice buttons

  // BBE-002: Bug bounty reward email automation (ported from private repo)
  BBE_DB?: D1Database;                     // Cloudflare D1 binding for bug_bounty_codes
  BBE_CSV?: string;                        // One-shot CSV payload (set via `wrangler secret put BBE_CSV`)
  BBE_ADMIN_TOKEN?: string;                // Bearer token for /api/bbe/* admin endpoints
  BBE_ALERT_EMAIL?: string;                // Ra'uf's email for alerts + digest
  BBE_BATCH_ID?: string;                   // e.g. "bug-bounty-batch-NNNNNN"
  BBE_BATCH_EXPIRATION?: string;           // ISO date, e.g. "2026-10-24"
  BBE_REDEEM_BASE?: string;                // Apple redeem URL prefix
  BBE_LOW_INVENTORY_THRESHOLD?: string;    // Default "100"
  BBE_EXPIRATION_WARN_DAYS?: string;       // Default "30"
  BBE_SKIP_EMAILS?: string;                // AC5.4: comma list (owner + family) that never get a reward code
}

// BBE-002: Adapter from Worker Env to BBE module's minimal D1 interface.
// Returns null when BBE_DB is not yet bound (pre-deploy state) so callers
// can short-circuit gracefully instead of crashing the worker.
function bbeEnv(env: Env): BBEEnv | null {
  if (!env.BBE_DB) return null;
  return {
    BBE_DB: env.BBE_DB as unknown as D1DatabaseLike,
    BBE_CSV: env.BBE_CSV,
    BBE_ADMIN_TOKEN: env.BBE_ADMIN_TOKEN,
    RESEND_API_KEY: env.RESEND_API_KEY,
    GITHUB_TOKEN: env.GITHUB_TOKEN,
    GITHUB_REPO: env.GITHUB_REPO,
    BBE_ALERT_EMAIL: env.BBE_ALERT_EMAIL,
    BBE_BATCH_ID: env.BBE_BATCH_ID,
    BBE_BATCH_EXPIRATION: env.BBE_BATCH_EXPIRATION,
    BBE_REDEEM_BASE: env.BBE_REDEEM_BASE,
    BBE_LOW_INVENTORY_THRESHOLD: env.BBE_LOW_INVENTORY_THRESHOLD,
    BBE_EXPIRATION_WARN_DAYS: env.BBE_EXPIRATION_WARN_DAYS,
    BBE_SKIP_EMAILS: env.BBE_SKIP_EMAILS,
  };
}

interface BugReport {
  description: string;
  category?: string;
  screenshot?: string; // base64 encoded
  email?: string;
  deviceInfo?: {
    model?: string;
    osVersion?: string;
    appVersion?: string;
    buildNumber?: string;
    currentScreen?: string;
    gameLanguage?: string;
    locale?: string;
    networkStatus?: string;
    availableMemoryMB?: number;
  };
}

interface ValidationError {
  field: string;
  message: string;
}

interface GitHubIssueResponse {
  number: number;
  html_url: string;
}

interface GitHubLabel {
  name: string;
}

interface WebhookPayload {
  action?: string;
  label?: {
    name?: string;
  };
  issue?: {
    number?: number;
    labels?: GitHubLabel[];
  };
}

// PIPE-008: Duplicate detection constants and types
const DEDUP_WINDOW_SECONDS = 604800; // 7 days

interface DedupEntry {
  issueNumber: number;
  issueUrl: string;
  createdAt: string;
  reportCount: number;
  fingerprint: string;
}

interface DedupResult {
  isDuplicate: boolean;
  originalIssueNumber?: number;
  originalIssueUrl?: string;
  reportCount?: number;
}

// C4 fix: Normalize snake_case device info keys from Swift's .convertToSnakeCase encoder
function normalizeDeviceInfo(raw: Record<string, unknown> | undefined): BugReport['deviceInfo'] {
  if (!raw) return undefined;
  return {
    model: (raw.model ?? raw.device_model) as string | undefined,
    osVersion: (raw.osVersion ?? raw.os_version) as string | undefined,
    appVersion: (raw.appVersion ?? raw.app_version) as string | undefined,
    buildNumber: (raw.buildNumber ?? raw.build_number) as string | undefined,
    currentScreen: (raw.currentScreen ?? raw.current_screen) as string | undefined,
    gameLanguage: (raw.gameLanguage ?? raw.game_language) as string | undefined,
    locale: raw.locale as string | undefined,
    networkStatus: (raw.networkStatus ?? raw.network_status) as string | undefined,
    availableMemoryMB: (raw.availableMemoryMB ?? raw.available_memory_mb ?? raw.available_memory_MB) as number | undefined,
  };
}

// Generate a unique confirmation ID
function generateConfirmationId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 8);
  return `BUG-${timestamp}-${random}`.toUpperCase();
}

// Strip HTML tags from text
function sanitizeText(text: string): string {
  return text
    .replace(/<[^>]*>/g, '') // Remove HTML tags
    .replace(/&[^;]+;/g, ' ') // Remove HTML entities
    .trim();
}

// Upload screenshot to R2 and return the public URL served by this worker
async function uploadScreenshot(
  env: Env,
  base64Data: string,
  confirmationId: string,
  workerOrigin: string
): Promise<string | null> {
  try {
    // Decode base64 to binary
    const binaryString = atob(base64Data);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    const key = `screenshots/${confirmationId}.png`;

    await env.SCREENSHOTS_BUCKET.put(key, bytes.buffer, {
      httpMetadata: { contentType: 'image/png' },
    });

    // Return the URL served by this worker's /screenshots/ route
    return `${workerOrigin}/screenshots/${confirmationId}.png`;
  } catch (error) {
    console.error('Screenshot upload to R2 failed:', error);
    return null;
  }
}

// Serve a screenshot from R2
async function handleScreenshotGet(env: Env, key: string): Promise<Response> {
  const object = await env.SCREENSHOTS_BUCKET.get(`screenshots/${key}`);
  if (!object) {
    return new Response('Not Found', { status: 404 });
  }

  const headers = new Headers();
  headers.set('Content-Type', object.httpMetadata?.contentType || 'image/png');
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  // Allow GitHub and browsers to embed the image
  headers.set('Access-Control-Allow-Origin', '*');

  return new Response(object.body, { headers });
}

// Validate the bug report payload
function validateBugReport(data: unknown): { valid: true; report: BugReport } | { valid: false; errors: ValidationError[] } {
  const errors: ValidationError[] = [];

  if (!data || typeof data !== 'object') {
    return { valid: false, errors: [{ field: 'body', message: 'Request body must be a JSON object' }] };
  }

  const report = data as Record<string, unknown>;

  // Validate description (required, 10-5000 chars)
  if (!report.description || typeof report.description !== 'string') {
    errors.push({ field: 'description', message: 'Description is required and must be a string' });
  } else {
    const desc = report.description.trim();
    if (desc.length < 10) {
      errors.push({ field: 'description', message: 'Description must be at least 10 characters' });
    } else if (desc.length > 5000) {
      errors.push({ field: 'description', message: 'Description must be 5000 characters or less' });
    }
  }

  // Validate category (optional, string)
  if (report.category !== undefined && typeof report.category !== 'string') {
    errors.push({ field: 'category', message: 'Category must be a string' });
  }

  // Validate screenshot (optional, base64 string)
  if (report.screenshot !== undefined) {
    if (typeof report.screenshot !== 'string') {
      errors.push({ field: 'screenshot', message: 'Screenshot must be a base64-encoded string' });
    } else if (report.screenshot.length > 5 * 1024 * 1024) {
      // ~5MB base64 limit
      errors.push({ field: 'screenshot', message: 'Screenshot must be less than 5MB' });
    }
  }

  // Validate email (optional, basic format check)
  if (report.email !== undefined && typeof report.email === 'string' && report.email.length > 0) {
    if (!report.email.includes('@') || !report.email.includes('.')) {
      errors.push({ field: 'email', message: 'Email must be a valid email address' });
    }
  }

  // Validate deviceInfo (optional, object) — accept both camelCase and snake_case keys
  const rawDeviceInfo = report.deviceInfo ?? report.device_info;
  if (rawDeviceInfo !== undefined && typeof rawDeviceInfo !== 'object') {
    errors.push({ field: 'deviceInfo', message: 'Device info must be an object' });
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    report: {
      description: sanitizeText(report.description as string),
      category: report.category as string | undefined,
      screenshot: report.screenshot as string | undefined,
      email: report.email as string | undefined,
      deviceInfo: normalizeDeviceInfo(rawDeviceInfo as Record<string, unknown> | undefined),
    },
  };
}

// Format the GitHub issue body
function formatIssueBody(report: BugReport, confirmationId: string, screenshotUrl?: string): string {
  const deviceInfo = report.deviceInfo;

  let body = `## Bug Report\n\n`;
  body += `**Confirmation ID:** \`${confirmationId}\`\n\n`;

  // Structured fields for pipeline parsing
  body += `**Expected behavior:**\nNot specified\n\n`;
  body += `**Actual behavior:**\n${report.description}\n\n`;
  body += `**Steps to reproduce:**\nSee bug report details below\n\n`;
  body += `**Current Screen:**\n${deviceInfo?.currentScreen || 'Not specified'}\n\n`;

  if (report.category) {
    body += `**Category:** ${report.category}\n\n`;
  }

  if (report.email) {
    body += `**Contact Email:** ${report.email}\n\n`;
  }

  body += `---\n\n`;
  body += `## Device Info\n\n`;

  if (deviceInfo) {
    body += `| Field | Value |\n`;
    body += `|-------|-------|\n`;
    if (deviceInfo.model) body += `| Device | ${deviceInfo.model} |\n`;
    if (deviceInfo.osVersion) body += `| iOS | ${deviceInfo.osVersion} |\n`;
    if (deviceInfo.appVersion) body += `| App Version | ${deviceInfo.appVersion} |\n`;
    if (deviceInfo.buildNumber) body += `| Build | ${deviceInfo.buildNumber} |\n`;
    if (deviceInfo.currentScreen) body += `| Screen | ${deviceInfo.currentScreen} |\n`;
    if (deviceInfo.gameLanguage) body += `| Game Language | ${deviceInfo.gameLanguage} |\n`;
    if (deviceInfo.locale) body += `| Locale | ${deviceInfo.locale} |\n`;
    if (deviceInfo.networkStatus) body += `| Network | ${deviceInfo.networkStatus} |\n`;
    if (deviceInfo.availableMemoryMB) body += `| Memory | ${deviceInfo.availableMemoryMB} MB |\n`;
  } else {
    body += `_No device info provided_\n`;
  }

  body += `\n---\n\n`;

  if (screenshotUrl) {
    body += `## Screenshot\n\n`;
    body += `![Screenshot](${screenshotUrl})\n\n`;
    body += `---\n\n`;
  } else if (report.screenshot) {
    // Fallback: embed base64 if R2 upload failed (will be truncated by GitHub for large images)
    body += `## Screenshot\n\n`;
    body += `![Screenshot](data:image/png;base64,${report.screenshot})\n\n`;
    body += `---\n\n`;
  }

  body += `_Submitted via Sorting History app_`;

  return body;
}

// truncateDescription imported from ./utils (Story 3.14)

// Create GitHub issue with retry logic
async function createGitHubIssue(
  env: Env,
  report: BugReport,
  confirmationId: string,
  screenshotUrl?: string
): Promise<{ success: true; issueNumber: number; issueUrl: string } | { success: false; error: string }> {
  const title = `[Bug] ${truncateDescription(report.description)}`;
  const body = formatIssueBody(report, confirmationId, screenshotUrl);
  const labels = ['from-app', 'needs-triage'];

  if (report.category) {
    labels.push(`category/${report.category.toLowerCase().replace(/\s+/g, '-')}`);
  }

  const maxRetries = 3;
  const delays = [1000, 2000, 4000]; // Exponential backoff

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/issues`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'SortingHistory-BugWebhook/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ title, body, labels }),
      });

      if (response.ok) {
        const data = await response.json() as GitHubIssueResponse;
        return {
          success: true,
          issueNumber: data.number,
          issueUrl: data.html_url,
        };
      }

      // Handle specific error cases
      if (response.status === 401) {
        return { success: false, error: 'GitHub authentication failed' };
      }
      if (response.status === 403) {
        return { success: false, error: 'GitHub rate limit or permissions error' };
      }
      if (response.status === 404) {
        return { success: false, error: 'GitHub repository not found' };
      }
      if (response.status === 422) {
        const errorData = await response.json() as { message?: string };
        return { success: false, error: `GitHub validation error: ${errorData.message || 'Unknown'}` };
      }

      // For other errors, retry
      console.error(`GitHub API attempt ${attempt + 1} failed: ${response.status}`);

    } catch (error) {
      console.error(`GitHub API attempt ${attempt + 1} error:`, error);
    }

    // Wait before retrying (except on last attempt)
    if (attempt < maxRetries - 1) {
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }

  return { success: false, error: 'Failed to create GitHub issue after 3 attempts' };
}

// CORS headers for preflight requests
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

// Helper to create a JSON response with CORS headers
function jsonResponse(body: Record<string, unknown>, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// ============================================================================
// GitHub Webhook Signature Verification (HMAC-SHA256)
// Uses Web Crypto API (Cloudflare Workers compatible)
// ============================================================================

async function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret: string
): Promise<boolean> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  const digest =
    'sha256=' +
    Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

  // Constant-time comparison to prevent timing attacks
  if (digest.length !== signature.length) {
    return false;
  }
  let mismatch = 0;
  for (let i = 0; i < digest.length; i++) {
    mismatch |= digest.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return mismatch === 0;
}

// ============================================================================
// BBE-002: /api/bbe/* admin endpoints + /api/reward-code/status public read
// ============================================================================

async function handleBBEAdmin(request: Request, env: Env, path: string): Promise<Response> {
  // Bearer token auth (BBE_ADMIN_TOKEN). All BBE admin endpoints require it.
  const auth = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/.exec(auth.trim());
  if (!env.BBE_ADMIN_TOKEN || !match || match[1] !== env.BBE_ADMIN_TOKEN) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  const env2 = bbeEnv(env);
  if (!env2) {
    return jsonResponse({ error: 'BBE_DB not bound on worker' }, 500);
  }
  // Ensure schema is present. Cheap when already initialized.
  await bbeInitSchemaAndImport(env2);

  if (path === '/api/bbe/status' && request.method === 'GET') {
    const inv = await bbeGetInventoryStatus(env2);
    return jsonResponse({ ok: true, inventory: inv });
  }
  if (path === '/api/bbe/manual-send' && request.method === 'POST') {
    let body: { recipient_email?: string; reason?: string; locale?: string };
    try { body = await request.json(); }
    catch { return jsonResponse({ error: 'Invalid JSON' }, 400); }
    const email = (body.recipient_email || '').trim();
    if (!email.includes('@')) return jsonResponse({ error: 'recipient_email required' }, 400);
    const res = await bbeHandleManualSend(env2, {
      recipient_email: email,
      reason: body.reason,
      locale: body.locale,
    });
    return jsonResponse(res, res.ok ? 200 : 409);
  }
  if (path === '/api/bbe/invalidate-batch' && request.method === 'POST') {
    let body: { reason?: string };
    try { body = await request.json(); } catch { body = {}; }
    const n = await bbeInvalidateAvailableCodes(env2, body.reason || 'manual-invalidate');
    return jsonResponse({ ok: true, invalidated: n });
  }
  if (path === '/api/bbe/import-csv' && request.method === 'POST') {
    const n = await bbeInitSchemaAndImport(env2);
    return jsonResponse({ ok: true, imported: n });
  }
  if (path === '/api/bbe/run-alerts' && request.method === 'POST') {
    await bbeRunInventoryAlertCheck(env2);
    return jsonResponse({ ok: true });
  }
  if (path === '/api/bbe/run-digest' && request.method === 'POST') {
    const res = await bbeRunWeeklyDigest(env2);
    return jsonResponse({ ok: true, ...res });
  }
  return jsonResponse({ error: `Unknown BBE route: ${path}` }, 404);
}

// BBE-002: Public read-only inventory status. Consumed by
// .github/workflows/daily-analysis-digest.yml so the digest banner can
// report accurate pool size instead of falling back to "EMPTY". No auth:
// the response contains only aggregate counts, no codes, no PII.
async function handleRewardCodeStatus(env: Env): Promise<Response> {
  const env2 = bbeEnv(env);
  if (!env2) {
    return jsonResponse({ remaining: 0, total: 0, low: false, empty: true, configured: false });
  }
  try {
    await bbeInitSchemaAndImport(env2);
    const inv = await bbeGetInventoryStatus(env2);
    const lowThreshold = parseInt(env.BBE_LOW_INVENTORY_THRESHOLD || '100', 10);
    return jsonResponse({
      remaining: inv.available,
      total: inv.total,
      reserved: inv.reserved,
      used: inv.used,
      invalidated: inv.invalidated,
      days_to_expiration: inv.daysToExpiration,
      low: inv.available < lowThreshold,
      empty: inv.available === 0,
      configured: true,
    });
  } catch (err) {
    console.error('BBE: reward-code/status failed', err);
    return jsonResponse({ remaining: 0, total: 0, low: false, empty: true, configured: false, error: 'lookup-failed' });
  }
}

// ============================================================================
// /api/commands - GitHub Webhook Handler (BBE reward-approved trigger)
// ============================================================================

async function handleCommandsWebhook(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  // Verify the webhook secret is configured
  if (!env.WEBHOOK_SECRET) {
    console.error('WEBHOOK_SECRET not configured - rejecting webhook');
    return jsonResponse({ error: 'Webhook not configured' }, 500);
  }

  // Read the raw body for signature verification
  const rawBody = await request.text();

  // Verify GitHub webhook signature
  const signature = request.headers.get('X-Hub-Signature-256');
  if (!signature) {
    return jsonResponse({ error: 'Missing signature header' }, 401);
  }

  const isValid = await verifyWebhookSignature(rawBody, signature, env.WEBHOOK_SECRET);
  if (!isValid) {
    return jsonResponse({ error: 'Invalid signature' }, 401);
  }

  // Parse the webhook payload
  let payload: WebhookPayload;
  try {
    payload = JSON.parse(rawBody) as WebhookPayload;
  } catch {
    return jsonResponse({ error: 'Invalid JSON payload' }, 400);
  }

  const eventType = request.headers.get('X-GitHub-Event');

  // BBE-002 / BUG-REWARD-EMAIL-OVERHAUL-001 (Option C):
  // Reward-code dispatch on `issues.labeled` events. Fires ONLY when the
  // `reward-approved` label is added (manual PM action). The previous
  // `approved-for-fix` / `approved` triggers were retired so reward
  // dispatch no longer fires automatically when triage approves a fix.
  // Runs in background so GitHub does not retry on Resend latency.
  if (eventType === 'issues' && payload.action === 'labeled') {
    const labelName = ((payload as { label?: { name?: string } }).label?.name || '').toLowerCase();
    if (labelName === 'reward-approved') {
      const env2 = bbeEnv(env);
      const issueNumber = (payload as { issue?: { number?: number } }).issue?.number;
      if (!env2 || !issueNumber) {
        return jsonResponse({ ignored: true, reason: 'BBE not configured or no issue number' });
      }
      ctx.waitUntil((async () => {
        try {
          await bbeInitSchemaAndImport(env2);
          const { email, gameLanguage, locale } = await bbeFetchReporterEmail(env2, issueNumber);
          const issueLabels = ((payload as { issue?: { labels?: { name?: string }[] } }).issue?.labels || [])
            .map((l) => l?.name || '');
          const result = await bbeDispatchReward(env2, {
            issueNumber,
            labels: issueLabels,
            recipientEmail: email,
            gameLanguage,
            locale,
          });
          console.log(`BBE dispatchReward for #${issueNumber}: ${result.status}${result.code ? ` (${result.code})` : ''}`);
        } catch (err) {
          console.error('BBE dispatchReward error:', err);
        }
      })());
      return jsonResponse({ accepted: true, issue_number: issueNumber, bbe: 'queued' });
    }
    return jsonResponse({ ignored: true, reason: `Label '${labelName}' is not a BBE trigger` });
  }

  return jsonResponse({ ignored: true, reason: `Event type '${eventType}' not handled` });
}

// PIPE-008: Duplicate Detection Helpers
// ============================================================================

async function sha256Hex(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function computeBugFingerprint(report: BugReport): Promise<string> {
  const screen = (report.deviceInfo?.currentScreen || 'unknown').toLowerCase().trim();
  const desc = report.description
    .toLowerCase()
    .replace(/[^\w\s]/g, '')  // strip punctuation
    .replace(/\s+/g, ' ')     // collapse whitespace
    .trim()
    .substring(0, 100);
  const raw = `${screen}|${desc}`;
  return sha256Hex(raw);
}

async function checkForDuplicate(
  env: Env,
  report: BugReport
): Promise<DedupResult> {
  try {
    const fingerprint = await computeBugFingerprint(report);
    const kvKey = `dedup:${fingerprint}`;
    const existing = await env.PIPELINE_KV.get(kvKey, 'json') as DedupEntry | null;

    if (existing) {
      // Increment report count and refresh TTL
      const updatedEntry: DedupEntry = {
        ...existing,
        reportCount: existing.reportCount + 1,
      };
      await env.PIPELINE_KV.put(kvKey, JSON.stringify(updatedEntry), {
        expirationTtl: DEDUP_WINDOW_SECONDS,
      });

      console.log(
        `[DEDUP] Duplicate detected — fingerprint=${fingerprint} original_issue=${existing.issueNumber} report_count=${updatedEntry.reportCount}`
      );

      return {
        isDuplicate: true,
        originalIssueNumber: existing.issueNumber,
        originalIssueUrl: existing.issueUrl,
        reportCount: updatedEntry.reportCount,
      };
    }

    // No match — caller will store the entry after creating the issue
    return { isDuplicate: false };
  } catch (err) {
    // Failsafe: if KV fails, proceed as non-duplicate
    console.error('[DEDUP] KV lookup failed, proceeding as new report:', err);
    return { isDuplicate: false };
  }
}

async function storeDedupEntry(
  env: Env,
  report: BugReport,
  issueNumber: number,
  issueUrl: string
): Promise<void> {
  try {
    const fingerprint = await computeBugFingerprint(report);
    const kvKey = `dedup:${fingerprint}`;
    const entry: DedupEntry = {
      issueNumber,
      issueUrl,
      createdAt: new Date().toISOString(),
      reportCount: 1,
      fingerprint,
    };
    await env.PIPELINE_KV.put(kvKey, JSON.stringify(entry), {
      expirationTtl: DEDUP_WINDOW_SECONDS,
    });
    console.log(`[DEDUP] Stored fingerprint=${fingerprint} for issue #${issueNumber}`);
  } catch (err) {
    console.error('[DEDUP] Failed to store dedup entry:', err);
  }
}

async function commentOnOriginalIssue(
  env: Env,
  issueNumber: number,
  reportCount: number,
  confirmationId: string,
  email?: string
): Promise<boolean> {
  const reporter = email ? `${email.substring(0, 3)}***@${email.split('@')[1] || '...'}` : 'anonymous';
  const body = `**Duplicate report received** (total: ${reportCount} reporters)\n\nReporter: ${reporter}\nConfirmation ID: \`${confirmationId}\``;
  try {
    const resp = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issueNumber}/comments`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'SortingHistory-BugWebhook/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ body }),
      }
    );
    if (resp.status === 404 || resp.status === 410) {
      console.warn(`[DEDUP] Original issue #${issueNumber} not found (${resp.status}), will fall back to new issue`);
      return false;
    }
    return resp.ok;
  } catch (err) {
    console.error(`[DEDUP] Failed to comment on issue #${issueNumber}:`, err);
    return false;
  }
}

async function upsertDuplicateTracker(
  env: Env,
  issueNumber: number,
  reportCount: number
): Promise<void> {
  const marker = `<!-- report_count:${reportCount} -->`;
  const trackerBody = `**Duplicate Tracker** ${marker}\n\nThis issue has been reported by ${reportCount} users.`;

  try {
    // List comments to find existing tracker
    const listResp = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issueNumber}/comments?per_page=100`,
      {
        headers: {
          'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'SortingHistory-BugWebhook/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      }
    );

    if (!listResp.ok) {
      console.error(`[DEDUP] Failed to list comments for issue #${issueNumber}: ${listResp.status}`);
      return;
    }

    const comments = await listResp.json() as Array<{ id: number; body?: string }>;
    const trackerComment = comments.find(c => c.body?.includes('<!-- report_count:'));

    if (trackerComment) {
      // PATCH existing tracker comment
      await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPO}/issues/comments/${trackerComment.id}`,
        {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'SortingHistory-BugWebhook/1.0',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          body: JSON.stringify({ body: trackerBody }),
        }
      );
    } else {
      // POST new tracker comment
      await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issueNumber}/comments`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'SortingHistory-BugWebhook/1.0',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          body: JSON.stringify({ body: trackerBody }),
        }
      );
    }
  } catch (err) {
    console.error(`[DEDUP] Failed to upsert duplicate tracker for issue #${issueNumber}:`, err);
  }
}

async function addDuplicateLabel(
  env: Env,
  issueNumber: number
): Promise<void> {
  try {
    await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issueNumber}/labels`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'SortingHistory-BugWebhook/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ labels: ['duplicate-report'] }),
      }
    );
  } catch (err) {
    console.error(`[DEDUP] Failed to add duplicate-report label to issue #${issueNumber}:`, err);
  }
}

async function clearDedupEntry(
  env: Env,
  report: BugReport
): Promise<void> {
  try {
    const fingerprint = await computeBugFingerprint(report);
    await env.PIPELINE_KV.delete(`dedup:${fingerprint}`);
  } catch {
    // Best-effort cleanup
  }
}

// Story 5.2: Health check endpoint handler
// ============================================================================

interface DigestHealthData {
  last_success?: string;
  last_failure?: string;
  status: 'ok' | 'error' | 'unknown';
  error_message?: string;
}

async function handleHealthCheck(env: Env): Promise<Response> {
  const now = new Date();
  let digestHealth: DigestHealthData = { status: 'unknown' };
  let stale = true;

  try {
    const raw = await env.PIPELINE_KV.get('health:digest');
    if (raw) {
      digestHealth = JSON.parse(raw) as DigestHealthData;
    }
  } catch {
    // KV read failed — report as unknown
  }

  // Determine staleness: stale if last_success is >24h ago or missing
  if (digestHealth.last_success) {
    const lastSuccess = new Date(digestHealth.last_success);
    const hoursSince = (now.getTime() - lastSuccess.getTime()) / (1000 * 60 * 60);
    stale = hoursSince > 24;
  }

  const body = {
    digest: {
      last_success: digestHealth.last_success || null,
      last_failure: digestHealth.last_failure || null,
      status: digestHealth.status,
      stale,
    },
    worker_version: '5.2',
    timestamp: now.toISOString(),
  };

  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Story 5.2: Alert email on digest dispatch failure
async function sendDigestFailureAlert(env: Env, errorMsg: string, triggeredAt: string): Promise<void> {
  if (!env.RESEND_API_KEY || !env.OWNER_EMAIL) {
    console.error('Cannot send digest failure alert: RESEND_API_KEY or OWNER_EMAIL not configured');
    return;
  }

  const result = await sendOwnerEmail(env, {
    from: 'Sorting History Pipeline <hello@sortinghistory.com>',
    to: env.OWNER_EMAIL,
    subject: 'ALERT: Digest dispatch failed',
    html: `
          <h2 style="color:#cb2431;">Digest Dispatch Failed</h2>
          <p><strong>Time:</strong> ${escapeHtml(triggeredAt)}</p>
          <p><strong>Error:</strong></p>
          <pre style="background:#f6f8fa;padding:12px;border-radius:6px;overflow-x:auto;">${escapeHtml(errorMsg)}</pre>
          <p style="margin-top:16px;">Check the <a href="https://sortinghistory.com/api/pipeline/health">health endpoint</a> for current status.</p>
          <hr style="margin-top:24px;border:none;border-top:1px solid #e1e4e8;">
          <p style="color:#6a737d;font-size:12px;">Sorting History Pipeline Monitor</p>
        `,
  });

  if (result.ok) {
    console.log('Digest failure alert email sent');
  } else {
    console.error(`Digest failure alert email failed: ${result.error}`);
  }
}

// Main Router
// ============================================================================

export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // BBE-002: route the weekly-digest cron (0 9 * * 1) to the BBE digest
    // runner instead of the pipeline digest dispatch. Other crons fall
    // through to the pipeline digest dispatch below.
    const cronExpr = (event as { cron?: string }).cron || '';
    if (cronExpr === '0 9 * * 1') {
      const env2 = bbeEnv(env);
      if (env2) {
        try {
          await bbeInitSchemaAndImport(env2);
          await bbeRunWeeklyDigest(env2);
          console.log('BBE weekly digest dispatched');
          // PIPE-SEMI-AUTO-BUG-FIX-001 AC5.4: the inventory/expiry alert used to
          // ride the daily 0 10 * * * cron, removed 2026-06-06, so it never ran.
          await bbeRunInventoryAlertCheck(env2);
        } catch (err) {
          console.error('BBE weekly digest failed:', err);
        }
      } else {
        console.log('BBE weekly digest skipped: BBE_DB not bound');
      }
      return;
    }

    // BBE-002: piggy-back BBE inventory + expiration alert on the morning
    // pipeline-digest cron. Best-effort; never blocks the main dispatch.
    if (cronExpr === '0 10 * * *') {
      const env2 = bbeEnv(env);
      if (env2) {
        ctx.waitUntil((async () => {
          try {
            await bbeInitSchemaAndImport(env2);
            await bbeRunInventoryAlertCheck(env2);
          } catch (err) {
            console.error('BBE inventory alert check failed:', err);
          }
        })());
      }
    }

    // Dispatch the Pipeline Digest via repository_dispatch (not workflow_dispatch)
    // BUGS_REPO_PAT has contents:write which covers repository_dispatch
    // but NOT actions:write which workflow_dispatch requires
    const triggeredAt = new Date(event.scheduledTime).toISOString();

    try {
      const response = await fetch(`https://api.github.com/repos/${env.BUGS_REPO}/dispatches`, {
        method: 'POST',
        headers: {
          'Authorization': `token ${env.BUGS_REPO_PAT}`,
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'SortingHistory-Pipeline-Cron',
        },
        body: JSON.stringify({
          event_type: 'digest-cron',
          client_payload: { triggered_at: triggeredAt },
        }),
      });

      if (!response.ok) {
        const body = await response.text();
        const errorMsg = `Digest dispatch HTTP ${response.status}: ${body}`;
        console.error(`Failed to dispatch digest: ${errorMsg}`);

        // Write failure to KV
        const existing = await env.PIPELINE_KV.get('health:digest');
        const prev: DigestHealthData = existing ? JSON.parse(existing) : { status: 'unknown' };
        await env.PIPELINE_KV.put('health:digest', JSON.stringify({
          ...prev,
          last_failure: triggeredAt,
          status: 'error',
          error_message: errorMsg,
        } satisfies DigestHealthData));

        // Send alert email via Resend
        await sendDigestFailureAlert(env, errorMsg, triggeredAt);
      } else {
        console.log(`Digest dispatched at ${triggeredAt}`);

        // Write success to KV
        await env.PIPELINE_KV.put('health:digest', JSON.stringify({
          last_success: triggeredAt,
          status: 'ok',
        } satisfies DigestHealthData));
      }
    } catch (err) {
      const errorMsg = `Digest dispatch exception: ${err instanceof Error ? err.message : String(err)}`;
      console.error(errorMsg);

      // Write failure to KV (best-effort)
      try {
        const existing = await env.PIPELINE_KV.get('health:digest');
        const prev: DigestHealthData = existing ? JSON.parse(existing) : { status: 'unknown' };
        await env.PIPELINE_KV.put('health:digest', JSON.stringify({
          ...prev,
          last_failure: new Date().toISOString(),
          status: 'error',
          error_message: errorMsg,
        } satisfies DigestHealthData));
      } catch {
        // KV write failed — nothing we can do
      }

      // Send alert email (best-effort)
      try {
        await sendDigestFailureAlert(env, errorMsg, triggeredAt);
      } catch {
        console.error('Failed to send digest failure alert email');
      }
    }
  },

  // FR-160: Send thank-you email to bug reporters via Resend
  async sendThankYouEmail(env: Env, email: string, gameLanguage: string | undefined, locale: string | undefined, issueNumber: number, confirmationId?: string): Promise<void> {
    if (!env.RESEND_API_KEY || !email) return;

    // Prefer in-game language over device locale for email language
    const lang = (gameLanguage || locale || 'en').toLowerCase();
    const isDE = lang.startsWith('de');
    const isPT = lang.startsWith('pt');
    const isNL = lang.startsWith('nl');
    const isES = lang.startsWith('es');

    const subject = isDE ? 'Danke f\u00FCr den Bugreport \u2014 wir sind dran'
      : isPT ? 'Obrigado pelo bug report \u2014 estamos nisso'
      : isNL ? 'Dank voor je melding \u2014 we pakken het op'
      : isES ? 'Gracias por el reporte \u2014 lo revisamos'
      : 'Thanks for the bug report \u2014 we\u2019re on it';

    const heading = isDE ? 'Hallo,'
      : isPT ? 'Ol\u00E1,'
      : isNL ? 'Hoi,'
      : isES ? 'Hola,'
      : 'Hi,';

    // BUG-REWARD-DISABLE-AUTO-ISSUANCE-001: structured copy with locked
    // "What happens next" bullets. No inline redeem links, no offer code in
    // this email -- that path is gated behind the manual `reward-approved`
    // label (see BBE-002 in this file). The reward sentence below is a
    // PROMISE of a possible future reward, not an offer code.
    const leadIn = isDE ? 'Danke, dass du dir die Zeit genommen hast, einen Fehler in Sorting History zu melden. Berichte von echten Spielern sind der schnellste Weg, das Spiel zu verbessern, und wir sch\u00E4tzen das wirklich.'
      : isPT ? 'Obrigado por dedicares o teu tempo a reportar um bug no Sorting History. Os relat\u00F3rios de jogadores reais s\u00E3o a forma mais r\u00E1pida de melhorarmos o jogo, e agradecemos genuinamente.'
      : isNL ? 'Bedankt dat je de tijd hebt genomen om een bug in Sorting History te melden. Rapporten van echte spelers zijn de snelste manier waarop we het spel verbeteren, en we waarderen het oprecht.'
      : isES ? 'Gracias por tomarte el tiempo de reportar un error en Sorting History. Los reportes de jugadores reales son la forma m\u00E1s r\u00E1pida en que mejoramos el juego, y de verdad lo apreciamos.'
      : 'Thanks for taking the time to report a bug in Sorting History. Reports from real players are the fastest way we improve the game, and we genuinely appreciate it.';

    const whatNextLabel = isDE ? 'Was als N\u00E4chstes passiert:'
      : isPT ? 'O que acontece a seguir:'
      : isNL ? 'Wat er nu gebeurt:'
      : isES ? 'Qu\u00E9 sucede a continuaci\u00F3n:'
      : 'What happens next:';

    const bulletWeek = isDE ? 'Fehler beheben wir meist innerhalb einer Woche.'
      : isPT ? 'Normalmente conseguimos corrigir bugs numa semana.'
      : isNL ? 'Bugfixes regelen we meestal binnen een week.'
      : isES ? 'Normalmente podemos resolver errores en una semana.'
      : 'We can usually address bug fixes within a week.';

    const bulletReward = isDE ? 'Wenn dein Bericht zu einem Fix oder einer Verbesserung f\u00FChrt, schicken wir dir einen einmaligen Code f\u00FCr 2 Monate Historiker Monatlich gratis als Dankesch\u00F6n, zusammen mit der Best\u00E4tigung, dass der Fix ausgeliefert ist.'
      : isPT ? 'Se o teu relat\u00F3rio levar a um fix ou melhoria, enviamos-te um c\u00F3digo \u00FAnico para 2 meses gr\u00E1tis de Historiador Mensal como agradecimento, junto com a confirma\u00E7\u00E3o de que o fix foi lan\u00E7ado.'
      : isNL ? 'Als je rapport leidt tot een fix of verbetering, sturen we je als bedankje een eenmalige code voor 2 maanden gratis Historicus Maandelijks, plus bevestiging dat de fix is uitgebracht.'
      : isES ? 'Si tu reporte lleva a un fix o mejora, te enviaremos un c\u00F3digo \u00FAnico para 2 meses gratis de Historiador Mensual como agradecimiento, junto con la confirmaci\u00F3n de que el fix se public\u00F3.'
      : 'If your report leads to a fix or improvement, we\u2019ll send you a one-time code for 2 free months of Historian Monthly as a thank-you, along with confirmation that the fix has shipped.';

    const bulletOnlyHear = isDE ? 'Du h\u00F6rst nur dann wieder von uns zu diesem Bericht, wenn er best\u00E4tigt ist, wenn wir mehr Infos brauchen, oder wenn der Fix ausgeliefert wird.'
      : isPT ? 'S\u00F3 voltar\u00E1s a ouvir de n\u00F3s sobre este relat\u00F3rio se for confirmado, se precisarmos de mais informa\u00E7\u00F5es, ou quando o fix for lan\u00E7ado.'
      : isNL ? 'Je hoort alleen weer van ons over dit rapport als het bevestigd is, als we meer info nodig hebben, of wanneer de fix wordt uitgebracht.'
      : isES ? 'Solo volver\u00E1s a saber de nosotros sobre este reporte si se confirma, si necesitamos m\u00E1s informaci\u00F3n, o cuando el fix se publique.'
      : 'You\u2019ll only hear from us again about this report if it\u2019s confirmed, if we need more info, or when the fix ships.';

    const refId = confirmationId ?? `BUG-${issueNumber}`;
    const refLine = isDE ? `Deine Berichts-ID ist ${refId} \u2014 zur Referenz aufbewahren.`
      : isPT ? `O teu ID de relat\u00F3rio \u00E9 ${refId} \u2014 guarda-o para refer\u00EAncia.`
      : isNL ? `Je rapport-ID is ${refId} \u2014 bewaar het ter referentie.`
      : isES ? `Tu ID de reporte es ${refId} \u2014 gu\u00E1rdalo como referencia.`
      : `Your report ID is ${refId} \u2014 keep it for reference.`;

    const thanksAgain = isDE ? 'Nochmals danke,'
      : isPT ? 'Mais uma vez, obrigado,'
      : isNL ? 'Nogmaals bedankt,'
      : isES ? 'Gracias de nuevo,'
      : 'Thanks again,';

    const closing = isDE ? 'Das Sorting History Team'
      : isPT ? 'A equipa do Sorting History'
      : isNL ? 'Het Sorting History team'
      : isES ? 'El equipo de Sorting History'
      : 'The Sorting History team';

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333;">
  <div style="text-align: center; padding: 20px 0; border-bottom: 2px solid #1a3a4a;">
    <h1 style="color: #1a3a4a; margin: 0; font-size: 24px;">Sorting History</h1>
  </div>
  <div style="padding: 30px 0;">
    <h2 style="color: #1a3a4a;">${heading}</h2>
    <p style="line-height: 1.6;">${leadIn}</p>
    <p style="line-height: 1.6; margin-top: 20px;"><strong>${whatNextLabel}</strong></p>
    <ul style="line-height: 1.6; padding-left: 20px;">
      <li style="margin-bottom: 8px;">${bulletWeek}</li>
      <li style="margin-bottom: 8px;">${bulletReward}</li>
      <li style="margin-bottom: 8px;">${bulletOnlyHear}</li>
    </ul>
    <p style="line-height: 1.6; margin-top: 20px;">${escapeHtml(refLine)}</p>
    <p style="line-height: 1.6; margin-top: 20px;">${thanksAgain}<br>${closing}</p>
  </div>
</body></html>`;

    const text = `${heading}\n\n${leadIn}\n\n${whatNextLabel}\n\n- ${bulletWeek}\n- ${bulletReward}\n- ${bulletOnlyHear}\n\n${refLine}\n\n${thanksAgain}\n${closing}\n`;

    // AC6: Check for duplicate — skip if email-sent label already on issue
    try {
      const labelsRes = await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issueNumber}/labels`,
        { headers: { 'Authorization': `token ${env.GITHUB_TOKEN}`, 'User-Agent': 'SortingHistory-Bug-Webhook' } }
      );
      if (labelsRes.ok) {
        const labels = await labelsRes.json() as Array<{ name: string }>;
        if (labels.some(l => l.name === 'email-sent')) {
          console.log(`FR-160: Skipping duplicate email for issue #${issueNumber}`);
          return;
        }
      }
    } catch { /* proceed if label check fails */ }

    try {
      const result = await sendOwnerEmail(env, {
        from: 'Sorting History <hello@sortinghistory.com>',
        to: email,
        subject,
        html,
        text,
      });

      if (!result.ok) {
        console.error(`FR-160: Email send failed: ${result.error}`);
        // AC5: Comment on GitHub issue about email failure
        await fetch(
          `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issueNumber}/comments`,
          {
            method: 'POST',
            headers: { 'Authorization': `token ${env.GITHUB_TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'SortingHistory-Bug-Webhook' },
            body: JSON.stringify({ body: `⚠️ Email delivery failed for ${email.substring(0, 3)}***@${email.split('@')[1] || '...'} (${result.error || 'unknown'})` }),
          }
        ).catch(() => {});
      } else {
        console.log(`FR-160: Thank-you email sent to ${email.substring(0, 3)}***`);
        // AC6: Add email-sent label to prevent duplicates on retry
        await fetch(
          `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issueNumber}/labels`,
          {
            method: 'POST',
            headers: { 'Authorization': `token ${env.GITHUB_TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'SortingHistory-Bug-Webhook' },
            body: JSON.stringify({ labels: ['email-sent'] }),
          }
        ).catch(() => {});
      }
    } catch (err) {
      console.error('FR-160: Email send error:', err);
      // AC5: Comment on GitHub issue about email error
      await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPO}/issues/${issueNumber}/comments`,
        {
          method: 'POST',
          headers: { 'Authorization': `token ${env.GITHUB_TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'SortingHistory-Bug-Webhook' },
          body: JSON.stringify({ body: `⚠️ Email delivery error for ${email.substring(0, 3)}***@${email.split('@')[1] || '...'}: ${err}` }),
        }
      ).catch(() => {});
    }
  },

  // PIPE-NOTIFY: Send per-bug owner notification email via Resend.
  // Fires immediately after a GitHub issue is created, BEFORE any LLM
  // (triage / fix) workflow runs. Independent of Claude SDK lifecycle.
  // No retry, no throw: GitHub issue is the durable record; failures log only.
  async sendOwnerNotifyEmail(
    env: Env,
    report: BugReport,
    issueNumber: number,
    screenshotUrl: string | undefined
  ): Promise<void> {
    if (!env.RESEND_API_KEY) {
      console.error(`BUG_${issueNumber}_NOTIFY_FAILED: RESEND_API_KEY not configured`);
      return;
    }
    if (!env.OWNER_EMAIL) {
      console.error(`BUG_${issueNumber}_NOTIFY_FAILED: OWNER_EMAIL not configured`);
      return;
    }

    const { subject, html, text } = buildOwnerNotifyEmail(report, issueNumber, screenshotUrl);

    const result = await sendOwnerEmail(env, {
      from: 'Sorting History <hello@sortinghistory.com>',
      to: env.OWNER_EMAIL,
      subject,
      html,
      text,
    });

    if (!result.ok) {
      console.error(`BUG_${issueNumber}_NOTIFY_FAILED: ${result.error}`);
      return;
    }
    console.log(`PIPE-NOTIFY: owner notify email sent for #${issueNumber}`);
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Serve screenshots from R2
    if (request.method === 'GET' && url.pathname.startsWith('/screenshots/')) {
      const key = url.pathname.replace('/screenshots/', '');
      if (!key) {
        return new Response('Not Found', { status: 404 });
      }
      return handleScreenshotGet(env, key);
    }

    // Story 5.2: Health endpoint — always returns 200, reports digest health from KV
    if (request.method === 'GET' && url.pathname === '/api/pipeline/health') {
      return handleHealthCheck(env);
    }

    // PIPE-SEMI-AUTO-BUG-FIX-001 AC6.2: all other /api/pipeline/* routes are retired
    if (url.pathname.startsWith('/api/pipeline/')) {
      return new Response('Not Found', { status: 404 });
    }

    // BBE-002: reward-code automation routes.
    if (request.method === 'GET' && url.pathname === '/api/reward-code/status') {
      return handleRewardCodeStatus(env);
    }
    if (url.pathname.startsWith('/api/bbe/')) {
      return handleBBEAdmin(request, env, url.pathname);
    }

    // PIPE-SEMI-AUTO-BUG-FIX-001 AC5: owner choice buttons + Mac pickup.
    if (url.pathname === '/api/case-choice') return handleCaseChoicePage(request, env, url);
    if (url.pathname === '/api/case-choices') return handleCaseChoicesList(request, env);
    if (url.pathname === '/api/case-choices/ack') return handleCaseChoicesAck(request, env);
    if (url.pathname === '/api/case-ask-player') {
      return handleCaseAskPlayer(request, env, {
        fetchReporterEmail: async (issue) => {
          const env2 = bbeEnv(env);
          if (!env2) return null;
          return (await bbeFetchReporterEmail(env2, issue)).email;
        },
      });
    }

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // Only accept POST requests for remaining routes
    if (request.method !== 'POST') {
      console.error(`405: method=${request.method} path=${url.pathname} ua=${request.headers.get('user-agent') || 'none'}`);
      return new Response(
        JSON.stringify({ error: 'Method not allowed. Use POST.' }),
        {
          status: 405,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    const path = url.pathname;

    // Route: POST /api/commands - GitHub webhook (BBE reward-approved trigger)
    if (path === '/api/commands') {
      return handleCommandsWebhook(request, env, ctx);
    }

    // Route: POST /api/case-report - PIPE-SEMI-AUTO-BUG-FIX-001 AC4.6 branded cause+fix email
    if (path === '/api/case-report') {
      return handleCaseReportRequest(request, env, url);
    }

    // Default: bug report handler (inline, uses main's C2/C3/C4 improvements)
    // Parse request body
    let data: unknown;
    try {
      data = await request.json();
    } catch {
      return new Response(
        JSON.stringify({ error: 'Invalid JSON in request body' }),
        {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    // Validate the bug report
    const validation = validateBugReport(data);
    if (!validation.valid) {
      return new Response(
        JSON.stringify({ error: 'Validation failed', details: validation.errors }),
        {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    const report = validation.report;
    const confirmationId = generateConfirmationId();

    // Check if GitHub token is configured
    if (!env.GITHUB_TOKEN) {
      // C2 fix: Return failure so the app retries later when config is fixed
      console.error('GITHUB_TOKEN not configured - bug report not sent to GitHub');
      return new Response(
        JSON.stringify({
          success: false,
          confirmation_id: confirmationId,
          message: 'Bug report could not be submitted. Please try again later.',
        }),
        {
          status: 503,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    // PIPE-008: Check for duplicate bug report before creating a new issue
    const dedup = await checkForDuplicate(env, report);

    if (dedup.isDuplicate && dedup.originalIssueNumber && dedup.originalIssueUrl) {
      // Verify the original issue still exists by attempting to comment on it
      const commentOk = await commentOnOriginalIssue(
        env, dedup.originalIssueNumber, dedup.reportCount!, confirmationId, report.email
      );

      if (commentOk) {
        // Original issue exists — handle as duplicate
        // Fire-and-forget: upsert tracker comment, add label
        ctx.waitUntil(upsertDuplicateTracker(env, dedup.originalIssueNumber, dedup.reportCount!));
        ctx.waitUntil(addDuplicateLabel(env, dedup.originalIssueNumber));

        // AC-7: Send thank-you email even for duplicate reporters
        // PIPE-011: Skip if reporter is the pipeline owner
        if (report.email) {
          const isOwner = env.OWNER_EMAIL && report.email.toLowerCase() === env.OWNER_EMAIL.toLowerCase();
          if (isOwner) {
            console.log(`FR-160: Skipping thank-you for owner-submitted duplicate report #${dedup.originalIssueNumber}`);
          } else {
            ctx.waitUntil(this.sendThankYouEmail(env, report.email, report.deviceInfo?.gameLanguage, report.deviceInfo?.locale, dedup.originalIssueNumber, confirmationId));
          }
        }

        // AC-14: Do NOT dispatch triage for duplicates
        return new Response(
          JSON.stringify({
            success: true,
            confirmation_id: confirmationId,
            issue_number: dedup.originalIssueNumber,
            issue_url: dedup.originalIssueUrl,
            message: 'Bug report linked to existing issue',
            duplicate: true,
          }),
          {
            status: 201,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          }
        );
      } else {
        // AC-8 Failsafe: original issue is gone (404/410), clear stale KV entry
        // and fall through to create a new issue
        console.warn(`[DEDUP] Failsafe: original issue #${dedup.originalIssueNumber} unreachable, creating new issue`);
        ctx.waitUntil(clearDedupEntry(env, report));
      }
    }

    // Upload screenshot to R2 if present
    let screenshotUrl: string | undefined;
    if (report.screenshot) {
      const workerOrigin = new URL(request.url).origin;
      const uploaded = await uploadScreenshot(env, report.screenshot, confirmationId, workerOrigin);
      if (uploaded) {
        screenshotUrl = uploaded;
      }
      // If upload fails, falls through — formatIssueBody will use base64 fallback
    }

    // Create GitHub issue
    const result = await createGitHubIssue(env, report, confirmationId, screenshotUrl);

    if (result.success) {
      // PIPE-008: Store dedup entry for this new issue
      ctx.waitUntil(storeDedupEntry(env, report, result.issueNumber, result.issueUrl));

      // PIPE-NOTIFY: per-bug owner email fires immediately after issue creation.
      // Single Resend send + log on failure; GitHub issue is the durable record.
      ctx.waitUntil(this.sendOwnerNotifyEmail(env, report, result.issueNumber, screenshotUrl));

      // FR-160 / BUG-REWARD-DISABLE-AUTO-ISSUANCE-001:
      // Send acknowledgment (thank-you) email in background. This email is
      // INTENTIONALLY a thank-you only: it does NOT carry a redeem code or
      // inline reward link. Apple silently no-ops FREE_TRIAL+REPLACE_INTRO_OFFERS
      // for any reporter in an active intro trial, so auto-issuance on
      // submission was retired (PR #53 + BUG-REWARD-DISABLE-AUTO-ISSUANCE-001).
      // Actual reward dispatch is gated behind the manual `reward-approved`
      // label (see BBE-002 issues.labeled handler above) -- do NOT add
      // auto-dispatch here without first reading BUG-REWARD-DISABLE-AUTO-ISSUANCE-001.
      // PIPE-011: Skip if reporter is the pipeline owner
      if (report.email) {
        const isOwner = env.OWNER_EMAIL && report.email.toLowerCase() === env.OWNER_EMAIL.toLowerCase();
        if (isOwner) {
          console.log(`FR-160: Skipping thank-you for owner-submitted report #${result.issueNumber}`);
        } else {
          ctx.waitUntil(this.sendThankYouEmail(env, report.email, report.deviceInfo?.gameLanguage, report.deviceInfo?.locale, result.issueNumber, confirmationId));
        }
      }

      return new Response(
        JSON.stringify({
          success: true,
          confirmation_id: confirmationId,
          issue_number: result.issueNumber,
          issue_url: result.issueUrl,
          message: 'Bug report submitted successfully',
        }),
        {
          status: 201,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    } else {
      // C2 fix: Return success: false so the app's retry queue re-sends the report
      console.error('GitHub issue creation failed:', result.error);
      return new Response(
        JSON.stringify({
          success: false,
          confirmation_id: confirmationId,
          message: 'Bug report could not be submitted. Please try again.',
        }),
        {
          status: 503,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }
  },
};
