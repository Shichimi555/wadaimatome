import { existsSync, readFileSync } from 'fs';
import type { Cookie } from 'playwright';

/**
 * Posts to X by driving the web UI with a logged-in session, because X no
 * longer offers an API tier this site can post through. Ported from
 * js/popular-videos-ranking, with the navigation made more patient: that
 * version waits for `networkidle`, which X never reaches (it holds streaming
 * connections open), and 15% of its runs time out because of it.
 */

const HOME_URL = 'https://x.com/home';
const COMPOSER = '[data-testid="tweetTextarea_0"]';
const POST_BUTTON = '[data-testid="tweetButtonInline"]';

export class SessionExpiredError extends Error {}
export class WrongAccountError extends Error {}
export class ComposeMismatchError extends Error {}
export class PostRejectedError extends Error {}
export class PostUnconfirmedError extends Error {}
export class AccountLockedError extends Error {}

/**
 * Throws when X has sent the session somewhere other than the timeline.
 * /account/access is the lock page X shows after flagging the account: the
 * cookies stay valid, but nothing loads until someone clears the challenge in
 * a real browser. It arrives late, behind a Cloudflare check, so callers
 * re-check after anything that waits.
 */
export function assertNotRedirected(url: string): void {
  if (/\/account\/access/.test(url)) {
    throw new AccountLockedError(`X locked the account (${url}).`);
  }
  if (/\/(login|i\/flow)/.test(url)) {
    throw new SessionExpiredError('Redirected to login: the cookies are no longer valid.');
  }
}

/** Draft.js keeps each line in its own block; that is where the text lives. */
export const COMPOSER_BLOCKS = '[data-contents] > div';

/** Pulls the @handle out of the sidebar account switcher's text. */
export function extractHandle(text: string): string {
  const match = text.match(/@([A-Za-z0-9_]{1,15})/);
  return match ? match[1] : '';
}

/**
 * Parses a Netscape cookies.txt export. Fields are:
 * domain, includeSubdomains, path, secure, expires, name, value
 */
export function parseNetscapeCookies(contents: string): Cookie[] {
  const cookies: Cookie[] = [];

  for (const line of contents.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const parts = trimmed.split('\t');
    if (parts.length < 7) continue;

    const [domain, , path, secure, expires, name, value] = parts;
    const cookie: any = {
      name,
      value,
      domain,
      path,
      secure: secure.toUpperCase() === 'TRUE',
      httpOnly: false,
      sameSite: 'Lax',
    };

    const expiry = Number(expires);
    if (expiry > 0) cookie.expires = expiry;
    cookies.push(cookie);
  }

  return cookies;
}

/** auth_token and ct0 are the two that actually carry the session. */
export function hasSessionCookies(cookies: Cookie[]): boolean {
  const names = new Set(cookies.map((c) => c.name));
  return names.has('auth_token') && names.has('ct0');
}

export function loadCookies(path: string): Cookie[] {
  if (!existsSync(path)) {
    throw new SessionExpiredError(`Cookie file not found: ${path}`);
  }

  const cookies = parseNetscapeCookies(readFileSync(path, 'utf-8'));
  if (!hasSessionCookies(cookies)) {
    throw new SessionExpiredError(`No auth_token/ct0 in ${path}`);
  }
  return cookies;
}

export interface PostOptions {
  cookiePath: string;
  dryRun?: boolean;
  headless?: boolean;
  /**
   * Handle the session must belong to. Exports from a browser holding several
   * logged-in accounts carry auth_multi, and X can open as the wrong one --
   * posting this site's articles from an unrelated account.
   */
  expectedHandle?: string;
  /**
   * Image to attach. Posts with media are shown to more people than bare
   * text; a failed upload is logged and the post goes out as text rather than
   * not at all.
   */
  imagePath?: string;
  /**
   * Posted as a reply to the new post once it is up, for carrying the link
   * outside the main post. Needs the new post's URL, so it is skipped (with a
   * warning) when X does not give one back. A failure here never undoes the
   * main post.
   */
  replyText?: string;
}

export interface PostResult {
  /** URL of the new post, or '' when it went out but X did not say where. */
  url: string;
  /** Whether the reply in `replyText` went out. */
  replied: boolean;
}

const FILE_INPUT = 'input[data-testid="fileInput"]';
const ATTACHMENTS = '[data-testid="attachments"]';

/**
 * Posts a single tweet. Returns the URL of the new post when X gives us one,
 * an empty string when it posted but the URL could not be read, or throws.
 */
export async function postTweet(text: string, options: PostOptions): Promise<PostResult> {
  const cookies = loadCookies(options.cookiePath);

  // Chromium, not Firefox: Firefox's contenteditable handling loses CJK text
  // on every entry method that survives Draft.js.
  // Imported lazily so the module can be unit tested without a browser.
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: options.headless ?? true });
  const context = await browser.newContext({
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    viewport: { width: 1280, height: 900 },
  });
  await context.addCookies(cookies);
  const page = await context.newPage();

  try {
    // domcontentloaded, not networkidle: X keeps streaming connections open,
    // so networkidle only fires by luck.
    await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

    assertNotRedirected(page.url());

    const handle = await readActiveHandle(page);
    assertNotRedirected(page.url());
    console.log(`[INFO] Signed in as @${handle || '(unknown)'}`);
    if (options.expectedHandle && handle && handle.toLowerCase() !== options.expectedHandle.toLowerCase()) {
      throw new WrongAccountError(
        `Session is @${handle}, expected @${options.expectedHandle}. Refusing to post.`
      );
    }

    const composed = await compose(page, text, options.imagePath);

    if (options.dryRun) {
      console.log(`[DRY RUN] Composer verified:\n${composed}`);
      if (options.replyText) console.log(`[DRY RUN] Would reply with:\n${options.replyText}`);
      console.log('[DRY RUN] Not posting.');
      return { url: '', replied: false };
    }

    await clickPost(page);
    const url = await waitForPostedUrl(page);

    let replied = false;
    if (options.replyText) {
      if (!url) {
        console.warn('[WARN] Posted, but X did not give the new URL, so the reply was skipped.');
      } else {
        replied = await postReply(page, url, options.replyText);
      }
    }
    return { url, replied };
  } finally {
    await browser.close();
  }
}

/**
 * Fills the composer on the current page (the timeline, or a post's reply
 * box -- X uses the same test ids for both), attaches the image, and waits
 * until X will accept the draft. Returns the text as the composer holds it.
 */
async function compose(page: any, text: string, imagePath?: string): Promise<string> {
  const composer = page.locator(COMPOSER).first();
  try {
    await composer.waitFor({ state: 'visible', timeout: 60000 });
  } catch (err) {
    assertNotRedirected(page.url());
    throw err;
  }
  await composer.click({ force: true });

  await composer.fill(text);

  // Verify before clicking anything. document.execCommand('insertText'),
  // which the implementation this was ported from uses, gets applied twice
  // by Draft.js in both Firefox and Chromium and silently doubles the body.
  const composed = await readComposerText(page);
  if (composed !== text) {
    throw new ComposeMismatchError(
      `Composer holds different text than intended.\n--- intended ---\n${text}\n--- composer ---\n${composed}`
    );
  }

  if (imagePath) await attachImage(page, imagePath);

  const postButton = page.locator(POST_BUTTON);
  await postButton.waitFor({ state: 'visible', timeout: 15000 });

  // X leaves the button disabled when it will not accept the draft -- most
  // often because it is over the character limit, or while an image is still
  // uploading. Treating that as a transient wait means clicking a dead button
  // and calling it a success.
  try {
    await page.waitForFunction(
      (sel: string) => {
        const el = document.querySelector(sel);
        return el !== null && el.getAttribute('aria-disabled') !== 'true';
      },
      POST_BUTTON,
      { timeout: 60000 }
    );
  } catch {
    throw new PostRejectedError(
      'X kept the post button disabled, so it will not accept this draft. ' +
        'Most likely the text is over the limit.'
    );
  }
  return composed;
}

async function attachImage(page: any, imagePath: string): Promise<void> {
  try {
    await page.locator(FILE_INPUT).first().setInputFiles(imagePath);
    await page.locator(ATTACHMENTS).first().waitFor({ state: 'visible', timeout: 30000 });
    console.log('[INFO] Image attached');
  } catch (err) {
    const line = err instanceof Error ? err.message.split('\n')[0] : String(err);
    console.warn(`[WARN] Could not attach the image, posting text only: ${line}`);
  }
}

// Playwright's own click does not work on this button: without force its
// actionability checks never pass and it times out, and with force it
// dispatches at coordinates that X's handler ignores -- which is why ten
// scheduled runs composed a post and then silently sent nothing. Calling
// click() on the element itself does fire X's handler.
async function clickPost(page: any): Promise<void> {
  await page.evaluate((sel: string) => {
    (document.querySelector(sel) as HTMLElement | null)?.click();
  }, POST_BUTTON);
}

/** Replies to a post of ours. Never throws: the post it hangs off is already out. */
async function postReply(page: any, postUrl: string, text: string): Promise<boolean> {
  try {
    await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    assertNotRedirected(page.url());
    await compose(page, text);
    await clickPost(page);
    await waitForPostedUrl(page);
    console.log('[INFO] Reply posted');
    return true;
  } catch (err) {
    const line = err instanceof Error ? err.message.split('\n')[0] : String(err);
    console.warn(`[WARN] Reply failed (the post itself is up): ${line}`);
    return false;
  }
}

async function readActiveHandle(page: any): Promise<string> {
  try {
    const button = page.locator('[data-testid="SideNav_AccountSwitcher_Button"]');
    await button.waitFor({ state: 'attached', timeout: 30000 });
    return extractHandle(await button.innerText());
  } catch {
    return '';
  }
}

/** Reads the composer back the way Draft.js stores it: one block per line. */
async function readComposerText(page: any): Promise<string> {
  return page.evaluate(
    ({ composer, blocks }: { composer: string; blocks: string }) => {
      const el = document.querySelector(composer);
      if (!el) return '';
      return Array.from(el.querySelectorAll(blocks))
        .map((b) => (b as HTMLElement).textContent ?? '')
        .join('\n');
    },
    { composer: COMPOSER, blocks: COMPOSER_BLOCKS }
  );
}

/**
 * Confirms the post actually landed and returns its URL when X offers one.
 *
 * The caller records history from this, so "probably fine" is not good enough:
 * an unconfirmed post marked as sent means the article is never tweeted, and
 * one marked as failed when it did send means it goes out twice. X gives two
 * independent signals -- a toast linking to the new post, and the composer
 * clearing -- so this requires at least one of them.
 */
async function waitForPostedUrl(page: any): Promise<string> {
  try {
    const toastLink = page.locator('[data-testid="toast"] a[href*="/status/"]');
    await toastLink.waitFor({ state: 'attached', timeout: 30000 });
    const href = await toastLink.getAttribute('href');
    if (href) return new URL(href, 'https://x.com').href;
  } catch {
    // Fall through to the composer check.
  }

  const cleared = await page
    .waitForFunction(
      ({ composer, blocks }: { composer: string; blocks: string }) => {
        const el = document.querySelector(composer);
        if (!el) return true;
        return Array.from(el.querySelectorAll(blocks))
          .every((b) => ((b as HTMLElement).textContent ?? '') === '');
      },
      { composer: COMPOSER, blocks: COMPOSER_BLOCKS },
      { timeout: 15000 }
    )
    .then(() => true)
    .catch(() => false);

  if (!cleared) {
    throw new PostUnconfirmedError(
      'Clicked post but saw neither the confirmation toast nor the composer clearing. ' +
        'Check the account before running again -- it may or may not have gone out.'
    );
  }
  return '';
}
