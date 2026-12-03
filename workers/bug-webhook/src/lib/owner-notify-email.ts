import { escapeHtml } from './html-escape';
import {
  GITHUB_ISSUES_BASE_URL,
  escapeHtmlWithBreaks,
  renderEmailButton,
  renderEmailFooter,
  renderEmailHeader,
  renderEmailPanel,
  renderEmailShell,
} from './email-layout';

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
  const behaviorHtml = escapeHtmlWithBreaks(behavior);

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

  const headerHtml = renderEmailHeader({
    badge: 'NEW BUG REPORT',
    title: `Report #${issueNumber}`,
  });

  const playerPanelHtml = renderEmailPanel({
    label: 'WHAT THE PLAYER WROTE',
    contentHtml: `<p style="margin:0;font-size:16px;color:#222222;line-height:1.5;">${behaviorHtml}</p>`,
    labelMarginBottom: '4px',
  });

  const tableHtml = `<table style="width:100%;border-collapse:collapse;margin:0 0 18px 0;">
        ${rowsHtml}
      </table>`;

  const buttonHtml = renderEmailButton({
    href: issueUrl,
    label: 'Open report',
  });

  const footerHtml = renderEmailFooter('Bug report alert');

  const html = renderEmailShell({
    headerHtml,
    bodyHtml: `${playerPanelHtml}\n      ${tableHtml}\n      ${buttonHtml}`,
    footerHtml,
  });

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
