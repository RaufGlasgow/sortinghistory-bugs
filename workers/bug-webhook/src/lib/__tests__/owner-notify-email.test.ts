import { describe, it, expect } from 'vitest';
import { buildOwnerNotifyEmail } from '../owner-notify-email';

describe('buildOwnerNotifyEmail', () => {
  it('escapes HTML tags and quotes in description and other fields', () => {
    const { html, text } = buildOwnerNotifyEmail(
      {
        description: 'Card shows <b>X</b> and "quotes" & \'apostrophes\'',
        category: '<b>History</b>',
        deviceInfo: {
          model: 'iPhone "Pro"',
          osVersion: '18.2',
          appVersion: '1.2.0',
          buildNumber: '99',
          currentScreen: '<GameView>',
          gameLanguage: 'English & German',
        },
      },
      767,
      'https://bugs.sortinghistory.com/screenshots/abc.png?a=1&b="x"',
    );

    expect(html).not.toContain('<b>X</b>');
    expect(html).toContain('Card shows &lt;b&gt;X&lt;/b&gt; and &quot;quotes&quot; &amp; &#39;apostrophes&#39;');
    expect(html).toContain('&lt;b&gt;History&lt;/b&gt;');
    expect(html).toContain('iPhone &quot;Pro&quot;, iOS 18.2');
    expect(html).toContain('&lt;GameView&gt;');
    expect(html).toContain('English &amp; German');
    expect(html).toContain(
      'href="https://bugs.sortinghistory.com/screenshots/abc.png?a=1&amp;b=&quot;x&quot;"',
    );
    expect(text).toContain('Card shows <b>X</b> and "quotes" & \'apostrophes\'');
  });

  it('includes branded header, app icon URL, issue link, footer, and omits removed sections', () => {
    const { html, text } = buildOwnerNotifyEmail(
      { description: 'Timer froze after tapping hint' },
      767,
    );

    expect(html).toContain('https://sortinghistory.com/images/app-icon.png');
    expect(html).toContain('width="80" height="80"');
    expect(html).toContain('NEW BUG REPORT');
    expect(html).toContain('Report #767');
    expect(html).toContain('WHAT THE PLAYER WROTE');
    expect(html).toContain('https://github.com/RaufGlasgow/Sorting-History/issues/767');
    expect(html).toContain('Open report');
    expect(html).toContain('Sorting History &mdash; Learn history by playing it');
    expect(html).toContain('Bug report alert');

    expect(html).not.toContain('<style');
    expect(html).not.toContain('Approve/Reject');
    expect(html).not.toContain('What happens next');

    expect(text).toContain('Report #767');
    expect(text).toContain('Timer froze after tapping hint');
    expect(text).toContain('https://github.com/RaufGlasgow/Sorting-History/issues/767');
  });

  it('shows "Not sent" for missing deviceInfo and category, and "None" when no screenshot', () => {
    const { html, text } = buildOwnerNotifyEmail(
      { description: 'Minimal bug report without metadata' },
      42,
    );

    const notSentMatches = html.match(/Not sent/g) || [];
    expect(notSentMatches.length).toBe(5);
    expect(html).not.toContain('View screenshot');
    expect(html).toContain('>None<');

    expect(text).toContain('Device: Not sent');
    expect(text).toContain('App version: Not sent');
    expect(text).toContain('Screen: Not sent');
    expect(text).toContain('Language: Not sent');
    expect(text).toContain('Category: Not sent');
    expect(text).toContain('Screenshot: None');
  });

  it('includes screenshot link only when screenshotUrl is provided', () => {
    const withScreenshot = buildOwnerNotifyEmail(
      { description: 'Visual glitch on timeline' },
      101,
      'https://bugs.sortinghistory.com/screenshots/BUG-123.png',
    );
    expect(withScreenshot.html).toContain('View screenshot');
    expect(withScreenshot.html).toContain('href="https://bugs.sortinghistory.com/screenshots/BUG-123.png"');
    expect(withScreenshot.text).toContain('Screenshot: https://bugs.sortinghistory.com/screenshots/BUG-123.png');

    const withoutScreenshot = buildOwnerNotifyEmail(
      { description: 'Visual glitch on timeline' },
      101,
    );
    expect(withoutScreenshot.html).not.toContain('View screenshot');
    expect(withoutScreenshot.html).toContain('>None<');
    expect(withoutScreenshot.text).toContain('Screenshot: None');
  });

  it('formats deviceInfo rows cleanly and preserves description cap and line breaks', () => {
    const longLine = 'A'.repeat(520);
    const withLong = buildOwnerNotifyEmail(
      {
        description: longLine,
        category: 'US History',
        deviceInfo: {
          model: 'iPhone 17 Pro',
          osVersion: '26.6',
          appVersion: '1.1.21',
          buildNumber: '142',
          currentScreen: 'GameplayView',
          gameLanguage: 'English',
        },
      },
      626,
    );

    expect(withLong.html).toContain('iPhone 17 Pro, iOS 26.6');
    expect(withLong.html).toContain('1.1.21 (142)');
    expect(withLong.html).toContain('GameplayView');
    expect(withLong.html).toContain('English');
    expect(withLong.html).toContain('US History');
    expect(withLong.html).toContain(`${'A'.repeat(500)}...`);
    expect(withLong.html).not.toContain('A'.repeat(501));

    const multiLine = buildOwnerNotifyEmail(
      { description: 'Line one\nLine two\r\nLine three' },
      627,
    );
    expect(multiLine.html).toContain('Line one<br>Line two<br>Line three');
  });

  describe('subject formatting', () => {
    it('strips leading bracket tags and keeps only the first sentence', () => {
      const email = buildOwnerNotifyEmail(
        { description: '[TEST 2026-11-28] New email design check. Not a real bug.' },
        768,
      );
      expect(email.subject).toBe('Bug report #768: New email design check.');

      const multiTag = buildOwnerNotifyEmail(
        { description: '[TEST] [Bug] Button did not respond! Tried twice.' },
        769,
      );
      expect(multiTag.subject).toBe('Bug report #769: Button did not respond!');
    });

    it('truncates long subjects at the last word boundary within 50 code points with an ellipsis', () => {
      const email = buildOwnerNotifyEmail(
        {
          description:
            'It took one of my freezes, but I finished the game one minute before midnight',
        },
        626,
      );
      expect(email.subject).toBe(
        'Bug report #626: It took one of my freezes, but I finished the…',
      );

      const noSpaces = buildOwnerNotifyEmail(
        { description: '1234567890'.repeat(6) },
        627,
      );
      expect(noSpaces.subject).toBe(`Bug report #627: ${'1234567890'.repeat(5)}…`);
    });

    it('preserves non-ASCII characters (Japanese, Russian, accents, emoji) without splitting code points', () => {
      const japanese = buildOwnerNotifyEmail(
        { description: 'ゲーム中にタイマーが止まりました。' },
        10,
      );
      expect(japanese.subject).toBe('Bug report #10: ゲーム中にタイマーが止まりました。');
      expect(japanese.subject).not.toContain('?');

      const emojiCut = buildOwnerNotifyEmail(
        { description: `${'あ'.repeat(49)}🚀extra` },
        11,
      );
      expect(emojiCut.subject).toBe(`Bug report #11: ${'あ'.repeat(49)}🚀…`);
    });

    it('uses bare "Bug report #<n>" for empty or tag-only descriptions', () => {
      const empty = buildOwnerNotifyEmail({ description: '' }, 5);
      expect(empty.subject).toBe('Bug report #5');

      const whitespace = buildOwnerNotifyEmail({ description: '   \n\t  ' }, 6);
      expect(whitespace.subject).toBe('Bug report #6');

      const tagOnly = buildOwnerNotifyEmail({ description: '[TEST 2026-11-28]' }, 7);
      expect(tagOnly.subject).toBe('Bug report #7');
    });

    it('uses only the first sentence for multi-line descriptions', () => {
      const multiLine = buildOwnerNotifyEmail(
        {
          description: 'Score reset after resuming.\nI was on round 8.\nPlease fix.',
        },
        12,
      );
      expect(multiLine.subject).toBe('Bug report #12: Score reset after resuming.');
    });
  });
});
