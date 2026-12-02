import { readdir, readFile, writeFile, mkdir, rm } from 'fs/promises';
import { join, dirname, resolve } from 'path';
import { pathToFileURL } from 'node:url';
import { breakingWeightOfText } from './trends';
import { buildTweet, buildLinkReply } from './x';
import { sendDiscordNotification } from './notify';
import { statSync } from 'fs';
import { tmpdir } from 'os';
import { articleUrl } from './urls';
import {
  postTweet,
  AccountLockedError,
  ComposeMismatchError,
  PostRejectedError,
  PostUnconfirmedError,
  SessionExpiredError,
  WrongAccountError,
} from './x-browser';

const ARTICLES_DIR = './src/content/articles';
const HISTORY_PATH = './data/tweet-history.json';
const STATE_PATH = './data/tweet-state.json';
const SITE_URL = process.env.SITE_URL || 'https://wadaimatome.com';

/**
 * Only breaking news gets tweeted. The site publishes ~32 articles a day;
 * posting all of them from a young account, every one an auto-generated post
 * carrying an outbound link, is the shape of a spam account. Weight 3 is the
 * weather/disaster and incident/accident tier from trends.ts.
 */
const MIN_BREAKING_WEIGHT = Number(process.env.TWEET_MIN_WEIGHT) || 3;
const DAILY_LIMIT = Number(process.env.TWEET_DAILY_LIMIT) || 5;
const PER_RUN_LIMIT = Number(process.env.TWEET_PER_RUN) || 1;
/**
 * Older than this and the news has stopped being news. It was 24 hours, and
 * with the daily cap resetting at JST midnight that meant the first runs of
 * each day spent the whole budget on yesterday's stories at 0:50-4:50 JST --
 * 307 of 384 posts went out between midnight and 5am.
 */
const MAX_AGE_HOURS = Number(process.env.TWEET_MAX_AGE_HOURS) || 6;
/** JST hours [start, end) when posting is allowed. Nobody reads at 3am. */
const ACTIVE_HOURS = parseActiveHours(process.env.TWEET_ACTIVE_HOURS || '7-24');
/**
 * Minimum gap between two posts. Five link posts in five consecutive hours is
 * what preceded most of the account locks.
 */
const MIN_GAP_MINUTES = Number(process.env.TWEET_MIN_GAP_MINUTES) || 110;
/**
 * After X locks the account or the session dies, wait this long before
 * opening a browser again -- unless the cookie file changes, which means
 * someone fixed it. Hitting the lock page every hour helps nothing.
 */
const BLOCK_RETRY_HOURS = Number(process.env.TWEET_BLOCK_RETRY_HOURS) || 6;
/** 'reply' puts the link in a self-reply; 'inline' keeps it in the post. */
const LINK_MODE: 'inline' | 'reply' = process.env.TWEET_LINK_MODE === 'reply' ? 'reply' : 'inline';
/** '0' posts text only. */
const ATTACH_IMAGE = process.env.TWEET_IMAGE !== '0';

export function parseActiveHours(spec: string): [number, number] {
  const m = spec.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return [0, 24];
  return [Number(m[1]), Number(m[2])];
}

/** Hour of day in JST, 0-23. */
export function jstHour(date: Date): number {
  return Number(date.toLocaleString('en-US', { timeZone: 'Asia/Tokyo', hour: 'numeric', hourCycle: 'h23' }));
}
const HISTORY_LIMIT = 500;

export interface ArticleMeta {
  slug: string;
  title: string;
  description: string;
  tags: string[];
  pubDate: Date;
  /** Copy the model wrote for X; '' for articles from before it did. */
  post?: string;
  keyword?: string;
}

export interface PostedEntry {
  slug: string;
  at: string;
  url?: string;
}

export interface TweetHistory {
  posted: PostedEntry[];
}

/** Calendar day in JST, as YYYY-MM-DD. */
export function jstDay(date: Date): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Tokyo' });
}

function frontmatterField(content: string, field: string): string {
  const match = content.match(new RegExp(`^${field}:\\s*"?(.+?)"?\\s*$`, 'm'));
  return match ? match[1].replace(/\\(["\\])/g, '$1') : '';
}

export function parseArticle(fileName: string, content: string): ArticleMeta | null {
  if (/^draft:\s*true\s*$/m.test(content)) return null;

  const pubDate = new Date(frontmatterField(content, 'pubDate'));
  if (Number.isNaN(pubDate.valueOf())) return null;

  let tags: string[] = [];
  const tagMatch = content.match(/^tags:\s*(\[.+?\])\s*$/m);
  if (tagMatch) {
    try {
      tags = JSON.parse(tagMatch[1]);
    } catch {
      tags = [];
    }
  }

  return {
    slug: fileName.replace(/\.md$/, ''),
    title: frontmatterField(content, 'title'),
    description: frontmatterField(content, 'description'),
    tags,
    pubDate,
    post: frontmatterField(content, 'post'),
    keyword: frontmatterField(content, 'trendKeyword'),
  };
}

/**
 * Words that describe how something is reported rather than what happened.
 * They are useful when ranking Google Trends headlines, but the article
 * descriptions here are written by the model, which sprinkles "〜を速報" over
 * ordinary sports and entertainment copy.
 */
const REPORTING_WORDS = ['速報', '緊急'];

/** Compounds where a keyword is figurative: 打線爆発 is not an explosion. */
const FIGURATIVE_PHRASES = ['打線爆発', '人気爆発', '爆発的', '爆発力'];

/**
 * Stricter than the trend ranking this shares a word list with. The title and
 * tags are factual; the description is marketing copy, so it is not consulted.
 * Measured over the 602 published articles this cuts the hit rate from 28% to
 * 19% -- about 6 a day, comfortably above the 5-a-day cap.
 */
export function breakingScore(article: ArticleMeta): number {
  let haystack = [article.title, ...article.tags].join(' ');
  for (const phrase of FIGURATIVE_PHRASES) haystack = haystack.split(phrase).join('');
  return breakingWeightOfText(haystack, REPORTING_WORDS);
}

/**
 * Picks what to post this run: recent, breaking, not already posted, newest
 * first, and within both the per-run and per-day caps.
 */
export function selectArticles(
  articles: ArticleMeta[],
  history: TweetHistory,
  now: Date,
  opts: {
    minWeight?: number;
    dailyLimit?: number;
    perRunLimit?: number;
    maxAgeHours?: number;
    activeHours?: [number, number];
    minGapMinutes?: number;
  } = {}
): ArticleMeta[] {
  const [startHour, endHour] = opts.activeHours ?? ACTIVE_HOURS;
  const hour = jstHour(now);
  if (hour < startHour || hour >= endHour) return [];

  const gapMs = (opts.minGapMinutes ?? MIN_GAP_MINUTES) * 60_000;
  const last = Math.max(0, ...history.posted.map((p) => new Date(p.at).valueOf() || 0));
  if (now.valueOf() - last < gapMs) return [];

  const minWeight = opts.minWeight ?? MIN_BREAKING_WEIGHT;
  const dailyLimit = opts.dailyLimit ?? DAILY_LIMIT;
  const perRunLimit = opts.perRunLimit ?? PER_RUN_LIMIT;
  const maxAgeHours = opts.maxAgeHours ?? MAX_AGE_HOURS;

  const today = jstDay(now);
  const postedToday = history.posted.filter((p) => jstDay(new Date(p.at)) === today).length;
  const budget = Math.min(perRunLimit, dailyLimit - postedToday);
  if (budget <= 0) return [];

  const alreadyPosted = new Set(history.posted.map((p) => p.slug));
  const oldest = now.valueOf() - maxAgeHours * 3600_000;

  return articles
    .filter((a) => !alreadyPosted.has(a.slug))
    .filter((a) => a.pubDate.valueOf() >= oldest && a.pubDate.valueOf() <= now.valueOf())
    .filter((a) => breakingScore(a) >= minWeight)
    .sort((a, b) => b.pubDate.valueOf() - a.pubDate.valueOf())
    .slice(0, budget);
}

async function readHistory(path: string): Promise<TweetHistory> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8'));
    return { posted: Array.isArray(parsed?.posted) ? parsed.posted : [] };
  } catch {
    return { posted: [] };
  }
}

async function writeHistory(path: string, history: TweetHistory): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const trimmed = { posted: history.posted.slice(-HISTORY_LIMIT) };
  await writeFile(path, JSON.stringify(trimmed, null, 2) + '\n', 'utf-8');
}

async function loadArticles(dir: string): Promise<ArticleMeta[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.md'));
  const articles: ArticleMeta[] = [];
  for (const file of files) {
    const parsed = parseArticle(file, await readFile(join(dir, file), 'utf-8'));
    if (parsed) articles.push(parsed);
  }
  return articles;
}

/** Remembers that X shut us out, so the next runs do not keep knocking. */
export interface BlockState {
  /** When the block was last seen. */
  since: string;
  reason: string;
  /** Cookie file mtime at that point; a newer file means someone fixed it. */
  cookieMtime: number;
}

export function shouldWaitOut(
  state: BlockState | null,
  cookieMtime: number,
  now: Date,
  retryHours = BLOCK_RETRY_HOURS
): boolean {
  if (!state) return false;
  if (cookieMtime > state.cookieMtime) return false;
  return now.valueOf() - new Date(state.since).valueOf() < retryHours * 3600_000;
}

async function readState(path: string): Promise<BlockState | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8'));
    return parsed?.since ? parsed : null;
  } catch {
    return null;
  }
}

async function writeState(path: string, state: BlockState | null): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state ?? {}, null, 2) + '\n', 'utf-8');
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** Errors that mean "a person has to do something", not "try again in an hour". */
function blockReason(err: unknown): string | null {
  if (err instanceof AccountLockedError) return 'X がアカウントをロックしています。ブラウザで @wadaiimatome にログインし、表示される確認を済ませてください（Cookie の再出力は不要なことが多い）。';
  if (err instanceof SessionExpiredError) return 'X のセッションが切れています。Cookie を出力し直して twitter_cookies.txt を置き換えてください。';
  if (err instanceof WrongAccountError) return '別アカウントのセッションになっています。@wadaiimatome だけでログインしたブラウザから Cookie を出力し直してください。';
  return null;
}

async function alert(message: string): Promise<void> {
  const targets = [
    ...new Set([process.env.DISCORD_ERROR_WEBHOOK_URL, process.env.DISCORD_WEBHOOK_URL].filter((u): u is string => !!u)),
  ];
  for (const webhookUrl of targets) {
    await sendDiscordNotification({ webhookUrl, content: message });
  }
}

export function ogImageUrl(slug: string, siteUrl = SITE_URL): string {
  return `${siteUrl}/og/${encodeURIComponent(slug)}.png`;
}

/** The site's own title card. Third-party news photos are not ours to repost. */
async function downloadOgImage(slug: string): Promise<string | undefined> {
  try {
    const res = await fetch(ogImageUrl(slug), { signal: AbortSignal.timeout(15000) });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) {
      console.warn(`[WARN] OG image unavailable (${res.status}), posting without it`);
      return undefined;
    }
    const path = join(tmpdir(), `wadaimatome-og-${process.pid}.png`);
    await writeFile(path, Buffer.from(await res.arrayBuffer()));
    return path;
  } catch (err) {
    console.warn(`[WARN] OG image download failed, posting without it: ${err}`);
    return undefined;
  }
}

async function main() {
  // '1' composes and prints without opening a browser, so the selection can be
  // checked without a session. 'browser' fills the composer but never posts.
  const dryRun = process.env.TWEET_DRY_RUN;
  const cookiePath = process.env.X_COOKIE_PATH;
  if (!cookiePath && dryRun !== '1') {
    console.error('X_COOKIE_PATH is not set');
    process.exit(1);
  }

  const now = new Date();
  const history = await readHistory(HISTORY_PATH);
  const articles = await loadArticles(ARTICLES_DIR);
  const selected = selectArticles(articles, history, now);

  const postedToday = history.posted.filter((p) => jstDay(new Date(p.at)) === jstDay(now)).length;
  console.log(
    `[INFO] ${articles.length} article(s) on disk, ${postedToday}/${DAILY_LIMIT} posted today, ${selected.length} to post now`
  );

  if (selected.length === 0) {
    console.log('[INFO] Nothing to tweet');
    return;
  }

  const state = await readState(STATE_PATH);
  const cookieMtime = cookiePath ? mtimeOf(cookiePath) : 0;
  if (dryRun !== '1' && shouldWaitOut(state, cookieMtime, now)) {
    console.log(`[INFO] Blocked since ${state!.since} (${state!.reason}); waiting before retrying`);
    return;
  }

  for (const article of selected) {
    const source = {
      title: article.title,
      description: article.description,
      post: article.post,
      keyword: article.keyword,
      url: articleUrl(article.slug),
      tags: article.tags,
    };
    const text = buildTweet(source, LINK_MODE === 'reply' ? 'none' : 'inline');
    const replyText = LINK_MODE === 'reply' ? buildLinkReply(source.url) : undefined;
    console.log(`[INFO] Posting ${article.slug} (weight x${breakingScore(article)})\n${text}`);

    if (dryRun === '1') {
      if (replyText) console.log(`[DRY RUN] Reply:\n${replyText}`);
      console.log('[DRY RUN] Not opening a browser, not posting.');
      continue;
    }

    const imagePath = ATTACH_IMAGE ? await downloadOgImage(article.slug) : undefined;

    let result;
    try {
      result = await postTweet(text, {
        cookiePath: cookiePath!,
        dryRun: dryRun === 'browser',
        expectedHandle: process.env.X_HANDLE || 'wadaiimatome',
        imagePath,
        replyText,
      });
    } catch (err) {
      if (imagePath) await rm(imagePath, { force: true });
      const reason = blockReason(err);
      if (reason) {
        // Say it once per block. The log keeps the hourly detail.
        if (!state) await alert(`🔒 X 自動投稿が止まっています: ${reason}\n復旧するまで ${BLOCK_RETRY_HOURS} 時間ごとに再確認します。`);
        await writeState(STATE_PATH, { since: now.toISOString(), reason: err instanceof Error ? err.message : String(err), cookieMtime });
      }
      throw err;
    }
    if (imagePath) await rm(imagePath, { force: true });
    if (dryRun) continue;

    if (state) {
      await writeState(STATE_PATH, null);
      await alert('✅ X 自動投稿が復旧しました');
    }

    history.posted.push({ slug: article.slug, at: now.toISOString(), url: result.url || undefined });
    await writeHistory(HISTORY_PATH, history);
    console.log(`[INFO] Posted: ${result.url || '(url unknown)'}${replyText ? ` (reply: ${result.replied ? 'ok' : 'failed'})` : ''}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    if (err instanceof PostUnconfirmedError) {
      console.error(`[ERROR] ${err.message}`);
      console.error('[ERROR] Not recorded as posted. Verify the account manually.');
    } else if (err instanceof PostRejectedError) {
      console.error(`[ERROR] ${err.message}`);
      console.error('[ERROR] Nothing was posted.');
    } else if (err instanceof ComposeMismatchError) {
      console.error(`[ERROR] ${err.message}`);
      console.error('[ERROR] Nothing was posted. The composer selectors probably changed.');
    } else if (err instanceof WrongAccountError) {
      console.error(`[ERROR] ${err.message}`);
      console.error('[ERROR] Re-export the cookies from a browser signed in only as that account.');
    } else if (err instanceof SessionExpiredError) {
      console.error(`[ERROR] ${err.message}`);
      console.error('[ERROR] Re-export the X cookies and try again.');
    } else if (err instanceof AccountLockedError) {
      console.error(`[ERROR] ${err.message}`);
      console.error('[ERROR] Sign in to X in a real browser, clear the challenge, then re-export the cookies.');
    } else {
      console.error('[ERROR] Tweet run failed:', err);
    }
    process.exit(1);
  });
}
