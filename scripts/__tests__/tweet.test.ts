import { describe, it, expect } from 'vitest';
import {
  breakingScore,
  jstDay,
  jstHour,
  parseActiveHours,
  shouldWaitOut,
  ogImageUrl,
  parseArticle,
  selectArticles,
  type ArticleMeta,
  type TweetHistory,
} from '../tweet';

const NOW = new Date('2026-08-18T12:00:00+09:00');

function article(overrides: Partial<ArticleMeta> = {}): ArticleMeta {
  return {
    slug: '2026-08-18-test',
    title: '平常運転のニュース',
    description: '特に何もありません',
    tags: ['雑談'],
    pubDate: new Date('2026-08-18T11:00:00+09:00'),
    ...overrides,
  };
}

const breaking = (slug: string, pubDate: Date) =>
  article({ slug, title: '東海道線で人身事故', pubDate });

const history = (posted: TweetHistory['posted'] = []): TweetHistory => ({ posted });

describe('jstDay', () => {
  it('should use the JST calendar day, not UTC', () => {
    expect(jstDay(new Date('2026-08-18T16:30:00Z'))).toBe('2026-08-19');
  });
});

describe('parseArticle', () => {
  const frontmatter = `---
title: "台風19号が接近"
description: "関東に上陸の見込み"
pubDate: 2026-08-18T09:00:00+09:00
tags: ["台風", "気象"]
---

本文`;

  it('should read the fields it needs', () => {
    const parsed = parseArticle('2026-08-18-台風.md', frontmatter);

    expect(parsed).toEqual({
      slug: '2026-08-18-台風',
      title: '台風19号が接近',
      description: '関東に上陸の見込み',
      tags: ['台風', '気象'],
      pubDate: new Date('2026-08-18T09:00:00+09:00'),
      post: '',
      keyword: '',
    });
  });

  it('should skip drafts', () => {
    expect(parseArticle('a.md', frontmatter.replace('---\n\n本文', 'draft: true\n---\n\n本文'))).toBeNull();
  });

  it('should skip a file with no usable pubDate', () => {
    expect(parseArticle('a.md', '---\ntitle: "x"\n---\n')).toBeNull();
  });

  it('should tolerate malformed tags', () => {
    const parsed = parseArticle('a.md', frontmatter.replace('["台風", "気象"]', '[broken'));
    expect(parsed?.tags).toEqual([]);
  });
});

describe('breakingScore', () => {
  it('should score weather and incidents highest', () => {
    expect(breakingScore(article({ title: '記録的な豪雨' }))).toBe(3);
    expect(breakingScore(article({ title: '中央線で人身事故' }))).toBe(3);
  });

  it('should score transport disruption in the middle', () => {
    expect(breakingScore(article({ title: '山手線が運転見合わせ' }))).toBe(2);
  });

  it('should score everything else at 1', () => {
    expect(breakingScore(article())).toBe(1);
  });

  it('should look at tags as well as the title', () => {
    expect(breakingScore(article({ tags: ['地震'] }))).toBe(3);
  });

  it('should ignore the description, which is model-written copy', () => {
    expect(breakingScore(article({ description: '大雨による事故で死亡' }))).toBe(1);
  });

  it('should not treat "速報" or "緊急" as evidence of breaking news', () => {
    expect(breakingScore(article({ title: '【速報】ドジャース戦の結果' }))).toBe(1);
    expect(breakingScore(article({ title: '緊急企画！夏の特集' }))).toBe(1);
  });

  it('should not read 打線爆発 as an explosion', () => {
    expect(breakingScore(article({ title: 'マーリンズ打線爆発で逆転勝利' }))).toBe(1);
  });

  it('should still catch a real explosion', () => {
    expect(breakingScore(article({ title: '工場で爆発事故' }))).toBe(3);
  });
});

describe('selectArticles', () => {
  it('should only pick breaking news', () => {
    const picked = selectArticles(
      [article({ slug: 'ordinary' }), breaking('urgent', new Date('2026-08-18T11:30:00+09:00'))],
      history(),
      NOW
    );

    expect(picked.map((a) => a.slug)).toEqual(['urgent']);
  });

  it('should prefer the newest when several qualify', () => {
    const picked = selectArticles(
      [
        breaking('older', new Date('2026-08-18T06:00:00+09:00')),
        breaking('newer', new Date('2026-08-18T11:30:00+09:00')),
      ],
      history(),
      NOW,
      { perRunLimit: 1 }
    );

    expect(picked.map((a) => a.slug)).toEqual(['newer']);
  });

  it('should skip anything already posted', () => {
    const picked = selectArticles(
      [breaking('done', new Date('2026-08-18T11:30:00+09:00'))],
      history([{ slug: 'done', at: '2026-08-18T11:35:00+09:00' }]),
      NOW
    );

    expect(picked).toEqual([]);
  });

  it('should skip news that has gone stale', () => {
    const picked = selectArticles(
      [breaking('old', new Date('2026-08-16T12:00:00+09:00'))],
      history(),
      NOW,
      { maxAgeHours: 24 }
    );

    expect(picked).toEqual([]);
  });

  it('should ignore articles dated in the future', () => {
    const picked = selectArticles(
      [breaking('future', new Date('2026-08-19T12:00:00+09:00'))],
      history(),
      NOW
    );

    expect(picked).toEqual([]);
  });

  it('should stop once the day is used up', () => {
    const posted = Array.from({ length: 5 }, (_, i) => ({
      slug: `posted-${i}`,
      at: '2026-08-18T09:00:00+09:00',
    }));
    const picked = selectArticles(
      [breaking('fresh', new Date('2026-08-18T11:30:00+09:00'))],
      history(posted),
      NOW,
      { dailyLimit: 5 }
    );

    expect(picked).toEqual([]);
  });

  it('should not count yesterday against today', () => {
    const posted = Array.from({ length: 5 }, (_, i) => ({
      slug: `posted-${i}`,
      at: '2026-08-17T09:00:00+09:00',
    }));
    const picked = selectArticles(
      [breaking('fresh', new Date('2026-08-18T11:30:00+09:00'))],
      history(posted),
      NOW,
      { dailyLimit: 5 }
    );

    expect(picked.map((a) => a.slug)).toEqual(['fresh']);
  });

  it('should never exceed the per-run limit', () => {
    const articles = Array.from({ length: 4 }, (_, i) =>
      breaking(`b-${i}`, new Date('2026-08-18T11:00:00+09:00'))
    );

    expect(selectArticles(articles, history(), NOW, { perRunLimit: 1 })).toHaveLength(1);
  });

  it('should honour a raised daily limit', () => {
    const articles = Array.from({ length: 4 }, (_, i) =>
      breaking(`b-${i}`, new Date('2026-08-18T11:00:00+09:00'))
    );

    expect(
      selectArticles(articles, history(), NOW, { perRunLimit: 3, dailyLimit: 10 })
    ).toHaveLength(3);
  });
});

describe('posting window', () => {
  const fresh = (slug: string, pubDate: Date) => breaking(slug, pubDate);

  it('should not post in the middle of the night', () => {
    const night = new Date('2026-08-18T02:50:00+09:00');
    expect(selectArticles([fresh('a', new Date('2026-08-18T02:10:00+09:00'))], history(), night)).toEqual([]);
  });

  it('should drop news older than the age limit', () => {
    const picked = selectArticles([fresh('old', new Date('2026-08-18T03:00:00+09:00'))], history(), NOW, {
      maxAgeHours: 6,
    });
    expect(picked).toEqual([]);
  });

  it('should keep a gap after the previous post', () => {
    const recent = history([{ slug: 'x', at: '2026-08-18T11:00:00+09:00' }]);
    expect(selectArticles([fresh('a', new Date('2026-08-18T11:30:00+09:00'))], recent, NOW, { minGapMinutes: 110 })).toEqual([]);
    const older = history([{ slug: 'x', at: '2026-08-18T09:30:00+09:00' }]);
    expect(selectArticles([fresh('a', new Date('2026-08-18T11:30:00+09:00'))], older, NOW, { minGapMinutes: 110 })).toHaveLength(1);
  });

  it('should parse the active hours setting', () => {
    expect(parseActiveHours('7-24')).toEqual([7, 24]);
    expect(parseActiveHours('nonsense')).toEqual([0, 24]);
    expect(jstHour(new Date('2026-08-18T15:30:00Z'))).toBe(0);
  });
});

describe('parseArticle copy for X', () => {
  it('should read the post and the trend keyword, unescaping quotes', () => {
    const md = `---\ntitle: "t"\ndescription: "d"\npubDate: 2026-08-18T09:00:00+09:00\ntags: []\ntrendKeyword: "新宿 火事"\npost: "\\"速報\\"新宿で火事"\n---\n`;
    const parsed = parseArticle('a.md', md);
    expect(parsed?.post).toBe('"速報"新宿で火事');
    expect(parsed?.keyword).toBe('新宿 火事');
  });
});

describe('shouldWaitOut', () => {
  const now = new Date('2026-08-18T12:00:00+09:00');
  const state = { since: '2026-08-18T10:00:00+09:00', reason: 'locked', cookieMtime: 100 };

  it('should not wait when nothing is blocked', () => {
    expect(shouldWaitOut(null, 100, now)).toBe(false);
  });

  it('should wait out a recent block', () => {
    expect(shouldWaitOut(state, 100, now, 6)).toBe(true);
  });

  it('should retry once the wait is over', () => {
    expect(shouldWaitOut(state, 100, now, 1)).toBe(false);
  });

  it('should retry at once when the cookies were replaced', () => {
    expect(shouldWaitOut(state, 200, now, 6)).toBe(false);
  });
});

describe('ogImageUrl', () => {
  it('should encode the slug', () => {
    expect(ogImageUrl('2026-12-02-火事', 'https://example.com')).toBe(
      'https://example.com/og/2026-12-02-%E7%81%AB%E4%BA%8B.png'
    );
  });
});
