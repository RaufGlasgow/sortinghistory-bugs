import { escapeHtml } from './html-escape';

export interface OwnerNotifyReport {
  description: string;
  category?: string;
  deviceInfo?: {
    model?: string;
    osVersion?: string;
    appVersion?: string;
    buildNumber?: string;
    currentScreen?: string;
    gameLanguage?: string;
  };
}

export interface OwnerNotifyEmail {
  subject: string;
  html: string;
  text: string;
}

const APP_ICON_URL = 'https://sortinghistory.com/images/app-icon.png';
const GITHUB_ISSUES_BASE_URL = 'https://github.com/RaufGlasgow/Sorting-History/issues';
const DESCRIPTION_MAX_LENGTH = 500;
const SUBJECT_MAX_CHARS = 50;
const NOT_SENT = 'Not sent';

function buildSubjectSnippet(description: string): string {
  let snippet = description.replace(/\s+/g, ' ').trim();
  snippet = snippet.replace(/^(?:\[[^\]]*\]\s*)+/, '').trim();

  if (!snippet) {
    return '';
  }

  const sentenceMatch = snippet.match(/[.!?。](?=\s|$)/);
  if (sentenceMatch && sentenceMatch.index !== undefined) {
    snippet = snippet.slice(0, sentenceMatch.index + 1);
  }

  const chars = Array.from(snippet);
  if (chars.length > SUBJECT_MAX_CHARS) {
    const head = chars.slice(0, SUBJECT_MAX_CHARS);
    const lastSpace = head.lastIndexOf(' ');
    if (lastSpace > 0) {
      const trimmed = head.slice(0, lastSpace).join('').replace(/[\p{P}\s]+$/u, '');
      snippet = `${trimmed || head.join('')}…`;
    } else {
      snippet = `${head.join('')}…`;
    }
  }

  return snippet;
}

function formatDevice(model?: string, osVersion?: string): string {
  const cleanModel = model?.trim();
  const cleanOs = osVersion?.trim();
  const formattedOs = cleanOs
    ? (/^ios\b/i.test(cleanOs) ? cleanOs : `iOS ${cleanOs}`)
    : undefined;

  if (cleanModel && formattedOs) {
    return `${cleanModel}, ${formattedOs}`;
  }
  return cleanModel || formattedOs || NOT_SENT;
}

function formatAppVersion(appVersion?: string, buildNumber?: string): string {
  const cleanApp = appVersion?.trim();
  const cleanBuild = buildNumber?.trim();

  if (cleanApp && cleanBuild) {
    return `${cleanApp} (${cleanBuild})`;
  }
  if (cleanApp) {
    return cleanApp;
  }
  if (cleanBuild) {
    return `(${cleanBuild})`;
  }
  return NOT_SENT;
}

function renderRow(label: string, valueHtml: string, isFirst: boolean): string {
  const borderStyle = isFirst ? '' : 'border-top:1px solid #eeeeee;';
  return `<tr>
          <td style="padding:7px 0;font-size:13px;color:#666666;${borderStyle}">${label}</td>
          <td style="padding:7px 0;font-size:13px;color:#333333;font-weight:600;text-align:right;${borderStyle}">${valueHtml}</td>
        </tr>`;
}

export function buildOwnerNotifyEmail(
  report: OwnerNotifyReport,
  issueNumber: number,
  screenshotUrl?: string,
): OwnerNotifyEmail {
  const snippet = buildSubjectSnippet(report.description || '');
  const subject = snippet
    ? `Bug report #${issueNumber}: ${snippet}`
    : `Bug report #${issueNumber}`;

  const issueUrl = `${GITHUB_ISSUES_BASE_URL}/${issueNumber}`;

  // Reporter description, capped at 500 chars with line breaks preserved.
  const fullBehavior = report.description || '';
  const behavior = fullBehavior.length > DESCRIPTION_MAX_LENGTH
    ? fullBehavior.substring(0, DESCRIPTION_MAX_LENGTH) + '...'
    : fullBehavior;
  const behaviorHtml = escapeHtml(behavior).replace(/\r\n|\r|\n/g, '<br>');

  const di = report.deviceInfo;
  const device = formatDevice(di?.model, di?.osVersion);
  const appVersion = formatAppVersion(di?.appVersion, di?.buildNumber);
  const screen = di?.currentScreen?.trim() || NOT_SENT;
  const language = di?.gameLanguage?.trim() || NOT_SENT;
  const category = report.category?.trim() || NOT_SENT;
  const cleanScreenshotUrl = screenshotUrl?.trim() || undefined;

  const screenshotHtml = cleanScreenshotUrl
    ? `<a href="${escapeHtml(cleanScreenshotUrl)}" style="color:#8B6914;text-decoration:underline;">View screenshot</a>`
    : 'None';

  const rowsHtml = [
    renderRow('Device', escapeHtml(device), true),
    renderRow('App version', escapeHtml(appVersion), false),
    renderRow('Screen', escapeHtml(screen), false),
    renderRow('Language', escapeHtml(language), false),
    renderRow('Category', escapeHtml(category), false),
    renderRow('Screenshot', screenshotHtml, false),
  ].join('\n        ');

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#fffdf8;">
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;padding:14px;background:#fffdf8;">
    <div style="background:#8B6914;padding:30px 22px 24px;text-align:center;border-radius:12px 12px 0 0;">
      <img src="${APP_ICON_URL}" width="80" height="80" alt="Sorting History" style="width:80px;height:80px;border-radius:18px;margin:0 auto 12px;display:block;" />
      <div style="display:inline-block;padding:4px 14px;background:#6b5010;border-radius:20px;margin-bottom:8px;">
        <span style="color:#ffffff;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px;">NEW BUG REPORT</span>
      </div>
      <h1 style="color:#ffffff;margin:0;font-size:21px;font-weight:700;line-height:1.25;">Report #${issueNumber}</h1>
    </div>
    <div style="padding:24px 22px;background:#ffffff;border-left:1px solid #e5e1d8;border-right:1px solid #e5e1d8;">
      <div style="margin:0 0 16px 0;padding:14px 16px;background:#fafaf8;border:1px solid #e5e1d8;border-left:4px solid #8B6914;border-radius:4px;">
        <p style="margin:0 0 4px 0;font-size:12px;color:#8B6914;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;">WHAT THE PLAYER WROTE</p>
        <p style="margin:0;font-size:16px;color:#222222;line-height:1.5;">${behaviorHtml}</p>
      </div>
      <table style="width:100%;border-collapse:collapse;margin:0 0 18px 0;">
        ${rowsHtml}
      </table>
      <div style="text-align:center;">
        <a href="${issueUrl}" style="display:inline-block;padding:14px 24px;background:#8B6914;color:#ffffff;text-decoration:none;border-radius:8px;font-size:15px;font-weight:700;margin:0 4px 8px;">Open report</a>
      </div>
    </div>
    <div style="padding:16px 22px;background:#f5f0e8;border:1px solid #e5e1d8;border-top:none;border-radius:0 0 12px 12px;text-align:center;">
      <p style="margin:0 0 4px 0;font-size:12px;color:#8B6914;font-weight:600;">Sorting History &mdash; Learn history by playing it</p>
      <p style="margin:0;font-size:10px;color:#aaaaaa;">Bug report alert</p>
    </div>
  </div>
</body></html>`;

  const text = [
    `NEW BUG REPORT — Report #${issueNumber}`,
    '',
    'WHAT THE PLAYER WROTE',
    behavior,
    '',
    `Device: ${device}`,
    `App version: ${appVersion}`,
    `Screen: ${screen}`,
    `Language: ${language}`,
    `Category: ${category}`,
    `Screenshot: ${cleanScreenshotUrl || 'None'}`,
    '',
    `Open report: ${issueUrl}`,
  ].join('\n');

  return { subject, html, text };
}
