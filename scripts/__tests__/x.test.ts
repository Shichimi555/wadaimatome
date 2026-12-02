import { describe, it, expect } from 'vitest';
import {
  TWEET_LIMIT,
  buildTweet,
  buildLinkReply,
  pickHashtags,
  toHashtag,
  truncateToWeight,
  weightedLength,
} from '../x';






describe('weightedLength', () => {
  it('should count Latin characters as 1', () => {
    expect(weightedLength('hello')).toBe(5);
  });

  it('should count Japanese characters as 2', () => {
    expect(weightedLength('話題')).toBe(4);
  });

  it('should count any URL as 23', () => {
    expect(weightedLength('https://wadaimatome.com/articles/a-very-long-slug-here/')).toBe(23);
  });

  it('should combine text and URLs', () => {
    expect(weightedLength('話題 https://wadaimatome.com/')).toBe(4 + 1 + 23);
  });
});

describe('truncateToWeight', () => {
  it('should leave text that already fits', () => {
    expect(truncateToWeight('短い', 10)).toBe('短い');
  });

  it('should cut to the budget and mark the cut', () => {
    const result = truncateToWeight('あいうえおかきくけこ', 10);

    expect(result.endsWith('…')).toBe(true);
    expect(weightedLength(result)).toBeLessThanOrEqual(10);
  });
});

describe('toHashtag', () => {
  it('should strip characters that would end the hashtag early', () => {
    expect(toHashtag('東京 都')).toBe('東京都');
    expect(toHashtag('株価・速報')).toBe('株価速報');
  });
});

describe('buildTweet', () => {
  const base = {
    title: 'タイトル',
    description: '本文の要約です',
    url: 'https://wadaimatome.com/articles/test/',
    tags: ['台風', '気象'],
  };

  it('should put the description, URL and hashtags together', () => {
    const tweet = buildTweet(base);

    expect(tweet).toContain('本文の要約です');
    expect(tweet).toContain('https://wadaimatome.com/articles/test/');
    expect(tweet).toContain('#台風 #気象');
    expect(tweet).not.toContain('#話題まとめ');
  });

  it('should stay inside the weighted limit for a long description', () => {
    const tweet = buildTweet({ ...base, description: 'あ'.repeat(500) });

    expect(weightedLength(tweet)).toBeLessThanOrEqual(TWEET_LIMIT);
    expect(tweet).toContain('…');
    expect(tweet).toContain('https://wadaimatome.com/articles/test/');
    expect(tweet).toContain('#台風');
  });

  it('should use at most two article hashtags', () => {
    const tweet = buildTweet({ ...base, tags: ['aa', 'bb', 'cc', 'dd'] });

    expect(tweet).toContain('#aa #bb');
    expect(tweet).not.toContain('#cc');
  });

  it('should stay within the limit for the longest real article seen', () => {
    const tweet = buildTweet({
      title: '横浜高校野球部元監督の渡辺元智氏が死去',
      description:
        '横浜高校野球部元監督の渡辺元智氏が死去。甲子園春夏通算27回出場、5度の優勝を誇り、松坂大輔氏ら数多くのスター選手を育てた名将の訃報に、球界に衝撃が走っています。',
      url: 'https://wadaimatome.com/articles/2026-08-17-%E6%B8%A1%E8%BE%BA%E5%85%83%E6%99%BA/',
      tags: ['渡辺元智', '高校野球'],
    });

    expect(weightedLength(tweet)).toBeLessThanOrEqual(TWEET_LIMIT);
  });

  it('should fall back to the title when there is no description', () => {
    expect(buildTweet({ ...base, description: '  ' })).toContain('タイトル');
  });
});



describe('pickHashtags', () => {
  it('should lead with the trend keyword, split on its spaces', () => {
    expect(pickHashtags('地震 福岡', ['震度5弱'])).toEqual(['地震', '福岡']);
  });

  it('should fill from the tags and drop duplicates', () => {
    expect(pickHashtags('マイクロン', ['マイクロン', '東広島市'])).toEqual(['マイクロン', '東広島市']);
  });

  it('should skip tags nobody would search', () => {
    expect(pickHashtags('2026', ['あ', 'とても長いハッシュタグになってしまう名前です', '火事'])).toEqual(['火事']);
  });
});

describe('buildTweet copy and link modes', () => {
  const base = {
    title: 'タイトル',
    description: '説明文',
    post: '新宿駅東口のビルで火事、消防車20台が出動',
    keyword: '新宿 火事',
    url: 'https://wadaimatome.com/articles/test/',
    tags: ['火災'],
  };

  it('should prefer the copy written for X', () => {
    const tweet = buildTweet(base);
    expect(tweet.startsWith('新宿駅東口のビルで火事')).toBe(true);
    expect(tweet).not.toContain('説明文');
    expect(tweet).toContain('#新宿 #火事');
  });

  it('should leave the URL out when it goes in a reply', () => {
    expect(buildTweet(base, 'none')).not.toContain('https://');
    expect(buildLinkReply(base.url)).toContain(base.url);
  });
});
