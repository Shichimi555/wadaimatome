/** X counts a tweet in weighted characters, not code points. */
export const TWEET_LIMIT = 280;

/** Every link is rewritten to t.co, so its length is fixed regardless of the URL. */
const URL_WEIGHT = 23;
const URL_PATTERN = /https?:\/\/\S+/g;

/**
 * X weights most CJK and emoji as 2 and Latin as 1, and every URL as 23.
 * https://developer.x.com/en/docs/counting-characters
 */
export function weightedLength(text: string): number {
  const urls = text.match(URL_PATTERN) ?? [];
  let weight = urls.length * URL_WEIGHT;
  for (const char of text.replace(URL_PATTERN, '')) {
    weight += isSingleWeight(char.codePointAt(0) ?? 0) ? 1 : 2;
  }
  return weight;
}

function isSingleWeight(codePoint: number): boolean {
  return (
    codePoint <= 0x10ff ||
    (codePoint >= 0x2000 && codePoint <= 0x200d) ||
    (codePoint >= 0x2010 && codePoint <= 0x201f) ||
    (codePoint >= 0x2032 && codePoint <= 0x2037)
  );
}

/** Trims to a weighted budget, adding an ellipsis when anything was cut. */
export function truncateToWeight(text: string, budget: number): string {
  if (weightedLength(text) <= budget) return text;

  let out = '';
  let weight = 0;
  for (const char of text) {
    const next = weight + (isSingleWeight(char.codePointAt(0) ?? 0) ? 1 : 2);
    if (next > budget - 1) break; // reserve 1 for the ellipsis
    out += char;
    weight = next;
  }
  return out.trimEnd() + '…';
}

/** Hashtags break on spaces and punctuation, so strip everything else out. */
export function toHashtag(tag: string): string {
  return tag.replace(/[^\p{L}\p{N}_]/gu, '');
}

/** Longer than this and a hashtag is a sentence nobody searches for. */
const MAX_HASHTAG_LENGTH = 15;
const MAX_HASHTAGS = 2;

/**
 * Hashtags people actually search: the trend keyword first (it is, by
 * definition, what is being searched right now), split on its spaces so
 * "地震 福岡" becomes #地震 #福岡 rather than #地震福岡, then the model's tags.
 *
 * There used to be a fixed #話題まとめ on every post. Nobody searches it, and
 * the same tag on every automated post is one more thing that makes an
 * account look like a bot.
 */
export function pickHashtags(keyword: string, tags: string[]): string[] {
  const candidates = [...keyword.split(/[\s　]+/), ...tags]
    .map(toHashtag)
    .filter((t) => t.length >= 2 && t.length <= MAX_HASHTAG_LENGTH && !/^\d+$/.test(t));
  return [...new Set(candidates)].slice(0, MAX_HASHTAGS);
}

export interface TweetSource {
  title: string;
  description: string;
  /** Copy the model wrote for X. Preferred over the description when present. */
  post?: string;
  /** The Google Trends keyword the article was written for. */
  keyword?: string;
  url: string;
  tags: string[];
}

/**
 * The text of the post itself. With `link: 'none'` the URL is left out, for
 * when it goes in a reply instead: X shows link posts to fewer people.
 */
export function buildTweet(opts: TweetSource, link: 'inline' | 'none' = 'inline'): string {
  const hashtags = pickHashtags(opts.keyword ?? '', opts.tags)
    .map((t) => `#${t}`)
    .join(' ');

  const tail = [hashtags, link === 'inline' ? opts.url : '']
    .filter(Boolean)
    .map((line) => `\n${line}`)
    .join('');
  const lead = opts.post?.trim() || opts.description.trim() || opts.title.trim();
  return truncateToWeight(lead, TWEET_LIMIT - weightedLength(tail)) + tail;
}

/** The self-reply that carries the link when the post itself does not. */
export function buildLinkReply(url: string): string {
  return `詳しくはこちら\n${url}`;
}
