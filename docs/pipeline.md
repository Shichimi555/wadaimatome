# 記事生成から X 投稿までの流れ

実行ホストは kats-dq（cron）。GitHub Actions は手動実行用の予備。

| 時刻 | ジョブ | 内容 |
| --- | --- | --- |
| 毎時 :10 | `generate.sh` | 記事生成 → commit → push |
| push 後 | Cloudflare | サイトのビルド・公開（`/articles/<slug>/` と `/og/<slug>.png`） |
| 毎時 :50 | `tweet.sh` | 投稿対象を選び、X へ投稿 |

## 1. 記事生成（scripts/generate.ts）

1. Google Trends RSS（JP）からトレンドを取得
2. 直近24時間に同じキーワードの記事があれば除外（dedup.ts）
3. 検索量 × 速報度（災害・事件=3、交通=2、その他=1）で並べ、上位3件を採用
4. 1位は Gemini（検索グラウンディング付き）、残りは Workers AI（ニュース本文を渡す）で執筆
5. 1回の生成で title / description / tags / body / **post（X 用本文）** を出力
6. ヒーロー画像（ニュースの og:image）と、Yahoo リアルタイム検索の実投稿を「ネットの反応」として付与
7. `src/content/articles/<日付>-<キーワード>.md` に保存し、Discord に公開通知

### commit の名義

記事 commit は `github-actions[bot]`（`41898282+github-actions[bot]@users.noreply.github.com`）名義。
オーナーのメールで author にすると contribution graph に毎時の自動 commit が積まれるため、
generate.sh と workflow の両方で `-c user.name/-c user.email` を明示している。ホストの git 設定は使わない。

## 2. X 投稿（scripts/tweet.ts）

選定条件（環境変数で変更可）:

| 条件 | 既定 | 変数 |
| --- | --- | --- |
| 速報度 | 3 以上（災害・事件・事故） | `TWEET_MIN_WEIGHT` |
| 記事の鮮度 | 公開から6時間以内 | `TWEET_MAX_AGE_HOURS` |
| 投稿時間帯 | JST 7〜24時 | `TWEET_ACTIVE_HOURS` |
| 前回投稿からの間隔 | 110分以上 | `TWEET_MIN_GAP_MINUTES` |
| 1日の上限 | 5件 | `TWEET_DAILY_LIMIT` |
| 1回の上限 | 1件 | `TWEET_PER_RUN` |

投稿内容:

- 本文: 記事生成時に書いた `post`（なければ description）
- ハッシュタグ: トレンドキーワード（空白で分割）→ 記事タグの順に最大2個。固定の `#話題まとめ` は廃止
- 画像: サイトの OG 画像（`/og/<slug>.png`）を添付。失敗時は文字のみで投稿（`TWEET_IMAGE=0` で無効）
- リンク: 既定は本文に含める。`TWEET_LINK_MODE=reply` で本文から外し、自己リプライに付ける

ロック・セッション切れ:

- X がアカウントをロック（`/account/access`）、またはセッション切れ・別アカウントのときは
  `data/tweet-state.json` に記録し、Discord に1回だけ通知
- 以後は6時間（`TWEET_BLOCK_RETRY_HOURS`）ブラウザを開かない。Cookie ファイルが更新されたら即再試行
- 復旧して投稿できたら Discord に復旧通知

## 確認方法

```
TWEET_DRY_RUN=1 npm run tweet        # 選定と本文だけ表示（ブラウザを開かない）
TWEET_DRY_RUN=browser npm run tweet  # 入力・画像添付まで行い、投稿しない
```
