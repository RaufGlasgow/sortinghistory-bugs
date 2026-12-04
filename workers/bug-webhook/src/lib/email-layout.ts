import { escapeHtml } from './html-escape';

export const APP_ICON_URL = 'https://sortinghistory.com/images/app-icon.png';
export const GITHUB_REPO_BASE_URL = 'https://github.com/RaufGlasgow/Sorting-History';
export const GITHUB_ISSUES_BASE_URL = `${GITHUB_REPO_BASE_URL}/issues`;

export interface EmailHeaderOptions {
  badge: string;
  title: string;
  subtitle?: string;
  backgroundColor?: string;
  badgeBackgroundColor?: string;
}

export interface EmailPanelOptions {
  label: string;
  contentHtml: string;
  background?: string;
  borderColor?: string;
  accentColor?: string;
  labelColor?: string;
  labelMarginBottom?: string;
}

export interface EmailButtonOptions {
  href: string;
  label: string;
  background?: string;
}

export interface EmailShellOptions {
  headerHtml: string;
  bodyHtml: string;
  footerHtml: string;
}

export function escapeHtmlWithBreaks(text: string): string {
  return escapeHtml(text).replace(/\r\n|\r|\n/g, '<br>');
}

export function renderEmailHeader(options: EmailHeaderOptions): string {
  const bg = options.backgroundColor || '#8B6914';
  const badgeBg = options.badgeBackgroundColor || '#6b5010';
  const subtitleHtml = options.subtitle
    ? `\n      <p style="color:#fff8e7;margin:8px 0 0;font-size:14px;line-height:1.4;">${escapeHtml(options.subtitle)}</p>`
    : '';

  return `<div style="background:${bg};padding:30px 22px 24px;text-align:center;border-radius:12px 12px 0 0;">
      <img src="${APP_ICON_URL}" width="80" height="80" alt="Sorting History" style="width:80px;height:80px;border-radius:18px;margin:0 auto 12px;display:block;" />
      <div style="display:inline-block;padding:4px 14px;background:${badgeBg};border-radius:20px;margin-bottom:8px;">
        <span style="color:#ffffff;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px;">${escapeHtml(options.badge)}</span>
      </div>
      <h1 style="color:#ffffff;margin:0;font-size:21px;font-weight:700;line-height:1.25;">${escapeHtml(options.title)}</h1>${subtitleHtml}
    </div>`;
}

export function renderEmailPanel(options: EmailPanelOptions): string {
  const background = options.background || '#fafaf8';
  const borderColor = options.borderColor || '#e5e1d8';
  const accentColor = options.accentColor || '#8B6914';
  const labelColor = options.labelColor || accentColor;
  const labelMarginBottom = options.labelMarginBottom || '6px';

  return `<div style="margin:0 0 16px 0;padding:14px 16px;background:${background};border:1px solid ${borderColor};border-left:4px solid ${accentColor};border-radius:4px;">
        <p style="margin:0 0 ${labelMarginBottom} 0;font-size:12px;color:${labelColor};font-weight:600;text-transform:uppercase;letter-spacing:0.5px;">${escapeHtml(options.label)}</p>
        ${options.contentHtml}
      </div>`;
}

export function renderEmailButton(options: EmailButtonOptions): string {
  const background = options.background || '#8B6914';
  return `<div style="text-align:center;">
        <a href="${escapeHtml(options.href)}" style="display:inline-block;padding:14px 24px;background:${background};color:#ffffff;text-decoration:none;border-radius:8px;font-size:15px;font-weight:700;margin:0 4px 8px;">${escapeHtml(options.label)}</a>
      </div>`;
}

export function renderEmailFooter(subtitle: string): string {
  return `<div style="padding:16px 22px;background:#f5f0e8;border:1px solid #e5e1d8;border-top:none;border-radius:0 0 12px 12px;text-align:center;">
      <p style="margin:0 0 4px 0;font-size:12px;color:#8B6914;font-weight:600;">Sorting History &mdash; Learn history by playing it</p>
      <p style="margin:0;font-size:10px;color:#aaaaaa;">${escapeHtml(subtitle)}</p>
    </div>`;
}

export function renderEmailShell(options: EmailShellOptions): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#fffdf8;">
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;padding:14px;background:#fffdf8;">
    ${options.headerHtml}
    <div style="padding:24px 22px;background:#ffffff;border-left:1px solid #e5e1d8;border-right:1px solid #e5e1d8;">
      ${options.bodyHtml}
    </div>
    ${options.footerHtml}
  </div>
</body></html>`;
}
