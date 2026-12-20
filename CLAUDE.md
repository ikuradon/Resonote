# Resonote

Nostr プロトコルを使ったメディアコメント同期システム。
NIP-73 (External Content IDs) + NIP-22 (Comments, kind:1111) + NIP-25 (Reactions, kind:7) を活用。

## Commands

```bash
pnpm run dev          # dev server (http://localhost:5173)
pnpm run build        # production build → .cloudflare/output/ (Workers Build Output)
pnpm run preview      # preview production build (vite preview = ローカル workerd で Worker 実行)
pnpm run check        # svelte-kit sync + svelte-check
pnpm run lint         # ESLint
pnpm run format:check # Prettier format check
pnpm run format       # Prettier auto-format
pnpm run test         # unit tests (vitest)
pnpm run test:coverage # unit tests with coverage
pnpm run test:e2e     # E2E tests (Playwright)
pnpm run lint:fix     # ESLint auto-fix
pnpm run build:ext:chrome  # build extension for Chrome → dist-extension/
pnpm run build:ext:firefox # build extension for Firefox → dist-extension/
pnpm run build:e2e-helpers  # build tsunagiya browser bundle for E2E
```

## Pre-commit Validation

**MUST** run all five checks before every commit/amend:

```bash
pnpm format:check && pnpm lint && pnpm check && pnpm test && pnpm test:e2e
```

This matches the CI pipeline order. Do not skip any step.
`.gitignore` を無視して `git add -f` で強制コミットしないこと。

- `pnpm lint` — `pnpm check` (svelte-check) only covers types, not ESLint rules like `no-unused-vars`, `no-undef`, or `svelte/require-each-key`
- `pnpm test:e2e` — E2E tests catch UI/navigation regressions that unit tests miss (e.g., resolve fallback breaking "Unsupported URL" expectations)

## Tech Stack

- **Framework**: SvelteKit 3 (SPA mode, Svelte 5 runes)。設定は `vite.config.ts` の `sveltekit({...})` に集約 (`svelte.config.js` は Kit 3 で廃止)
- **Adapter**: @sveltejs/adapter-cloudflare 10.x (Cloudflare Workers + static assets, SSR + API via hooks.server.ts)。Worker 設定は `cloudflare.config.ts` (`cf/config`)
- **API**: Hono (src/server/api/, SvelteKit hooks.server.ts 経由で `/api/` をハンドル)
- **Styling**: Tailwind CSS v4 (`@tailwindcss/vite` plugin)
- **Nostr**: Auftakt runtime (`@auftakt/core` + `@auftakt/resonote` + `@auftakt/adapter-dexie`) (verifier/signer/storage)
- **Auth**: @konemono/nostr-login (`init()` + `nlAuth` DOM event)
- **NIP utils**: @auftakt/core codec/signing helpers
- **Package manager**: pnpm

## Code Style

- Indent: 2 spaces
- Single quotes in TS/JS unless interpolating
- `const` over `let`, no `var`
- Svelte 5 runes (`$state`, `$derived`, `$effect`, `$props`)
- File extensions in imports: `.js` (even for `.ts` files, per SvelteKit convention)
- `.svelte.ts` suffix for files using Svelte runes outside components

## Architecture

### Directory Structure

- `src/app/bootstrap/` — Session initialization orchestrator (login/logout sequence)
- `src/app/ui/` — App shell view-model and app-wide presentation orchestration
- `src/features/comments/` — Comments feature slice (domain/application/infra/ui)
- `src/features/content-resolution/` — Content resolution feature slice (domain/application/infra/ui)
- `src/features/auth/` — Auth gateway (nostr-login infra 分離)
- `src/features/bookmarks/` — Bookmarks domain + application (parse, add/remove publish)
- `src/features/follows/` — Follows domain + application + infra (extractFollows, follow/unfollow, WoT fetch)
- `src/features/mute/` — Mute application + ui (publishMuteList, mute-settings VM)
- `src/features/notifications/` — Notifications domain + ui (classifier, display helpers, feed VM, subscription VM)
- `src/features/profiles/` — Profiles domain + application + ui (model, profile-queries, page/header VMs)
- `src/features/relays/` — Relays domain + application + ui (parseRelayTags, publishRelayList, settings VM)
- `src/features/sharing/` — Sharing domain + application + ui (share-link, sendShare, share-button VM)
- `src/features/playback/` — Playback domain types
- `src/features/extension-bridge/` — Extension bridge typed events
- `src/features/nip19-resolver/` — NIP-19 event fetch (fetchNostrEvent)
- `src/shared/` — Public runtime boundary ($shared alias): browser bridges, nostr helpers, content contracts, shared utils
- `src/lib/components/` — Presentational components and component-local presentation helpers only
- `src/shared/i18n/` — Translation runtime API (`t`, locales, message dictionaries)
- `src/lib/` — `src/lib/components/` のみ残存。runtime ownership を置かない。新規業務ロジック追加禁止。
- `src/web/` — SvelteKit entry points (routes, app.html, app.css)
- `src/server/` — Server-side API (Hono routes, middleware, utilities)
- `src/extension/` — Browser extension (Chrome/Firefox Manifest V3)
- `static/` — Static assets copied to build output (favicon, etc.)

### Path Aliases

`vite.config.ts` の `sveltekit({ alias })` で定義 (TS 側は `$app/tsconfig` に自動生成)。`vite.config.extension.ts` には同じ alias の一部 (`$shared`, `$features`, `$appcore`, `$extension`, `$lib`。`$server` は無し) を手動で定義している。Kit 3 では `alias` オプションと `$lib` は deprecated (build 時に `config_option_deprecated_alias` 警告) — 将来 `package.json#imports` (`#lib` 等) への移行が必要。

- `$lib` — `src/lib` (presentation / component-local helpers only)
- `$shared` — `src/shared` (public runtime boundary)
- `$features` — `src/features` (feature slices)
- `$appcore` — `src/app` (bootstrap, session)
- `$extension` — `src/extension` (browser extension)
- `$server` — `src/server` (server-side API)

### Feature Slice Architecture

Feature slices follow a layered structure:

- `domain/` — Pure types and functions (no infra dependencies). Test-friendly.
- `application/` — Use cases orchestrating domain + infra. UI calls these instead of infra directly.
- `infra/` — External I/O (relay/session runtime, IndexedDB, fetch, browser APIs)
- `ui/` — View models (.svelte.ts) and Svelte components
- Dependency direction: `ui → application → domain`, `ui → application → infra → shared`
- UI components import from `application/` or `domain/`, never from infra directly.
- `src/lib/stores/` は削除済み。UI-support runtime ownership は `src/shared/browser/*` に置く。
- Public stateful APIs live in `src/shared/browser/*` and feature/domain owners live in `src/features/*`.
- route は feature/app の facade として扱う。
- `src/lib/components/**/*.svelte.ts` は component-local presentation helper に限定し、business logic は置かない。
- 複数箇所で使う表示ルールは `$shared/*` または feature helper へ先に集約する。
- `CommentList` の profile preload のような read-side preload も component-local helper ではなく feature helper 側で持つ。

### ContentProvider Pattern

`src/shared/content/types.ts` defines `ContentProvider` interface and `ContentId` type.
Each platform implements this interface. Extension-only providers set `requiresExtension: true`.
Nostr tags are generated via `toNostrTag()` returning NIP-73 tags. i タグ形式は `platform:type:id` で統一。
`toNostrTag()` の value prefix は `contentKind()` の返り値と一致させること (例: K=`spotify:track` なら I=`spotify:track:xxx`)。
`toNostrTag()` / `contentKind()` では文字列ハードコードではなく `contentId.type` を使う。Podcast feed は `podcast:feed:` prefix (サーバー解決後は `podcast:guid:` + 実UUID)。
Supported: Spotify, YouTube, Vimeo, SoundCloud, Mixcloud, Spreaker, Niconico, Podbean, Audio (直URL), Podcast (RSS), Netflix, Prime Video, Disney+, Apple Music, Fountain.fm, AbemaTV, TVer, U-NEXT
Web embed 対応: Spotify, YouTube, Vimeo, SoundCloud, Mixcloud, Spreaker, Niconico, Podbean, Audio

### Bookmarks

kind:10003 で外部コンテンツを `i` タグ (NIP-73 拡張) でブックマーク。NIP-51 標準外だが、他クライアントは不明タグを無視するので互換性に害はない。読み取り側は `i`/`e`/`r` タグを parse する。

### Embed Component Pattern

各 embed コンポーネントの共通パターン:

- Props: `contentId: ContentId`, `openUrl?: string`
- `updatePlayback(positionMs, durationMs, isPaused)` で player store 同期
- `resonote:seek` イベント (`detail.positionMs`) でシーク受信
- `setContent(contentId)` で現在再生中コンテンツを登録
- ブランドローディング画面: `EmbedLoading` コンポーネント (アイコン snippet + `WaveformLoader` 波形アニメーション + 時間ベース進捗)
- ローディングタイムアウト (15-20秒) → エラー + ソースリンク
- SoundCloud/Podbean: oEmbed API で embed URL 解決 (CORS プロキシ経由)
- Spreaker: widgets.js を毎回 remove+re-add (SPA 再ナビゲーション対応)

### Server API (Hono)

- `src/server/api/app.ts`: Hono アプリケーション (全ルートの統合 + ミドルウェア適用)
- `src/server/api/bindings.ts`: Cloudflare Workers 環境変数の型定義
- `src/server/api/podcast.ts`: RSS パース + NIP-B0 ブックマーク署名 + 音声メタデータ解析
- `src/server/api/podbean.ts`: Podbean oEmbed プロキシ
- `src/server/api/oembed.ts`: oEmbed メタデータプロキシ (Spotify, YouTube, SoundCloud, Vimeo) — プラットフォーム別 type/id バリデーション付き
- `src/server/api/youtube.ts`: YouTube プレイリスト/チャンネルの Atom RSS フィードパース (最新 15 件)
- `src/server/api/system.ts`: システム鍵の pubkey 公開
- `src/server/api/middleware/cache.ts`: キャッシュミドルウェア
- `src/server/api/middleware/rate-limit.ts`: IP ベース in-memory レートリミッター (60s/30req、eviction 付き)
- `src/server/api/middleware/error-handler.ts`: エラーハンドリングミドルウェア
- `src/server/lib/audio-metadata.ts`: ID3v2/Vorbis/FLAC メタデータパーサー
- `src/server/lib/safe-fetch.ts`: SSRF 防御 — `safeFetch()` で全 server-side fetch を行う (リダイレクト各ホップで `assertSafeUrl()` 検証)
- `src/hooks.server.ts`: SvelteKit hooks — `/api/` パスを Hono アプリにルーティング。bindings (`env`) と `waitUntil` は `cloudflare:workers` モジュールから取得 (adapter-cloudflare 8 以降 `event.platform` は渡されない)。型は `src/cloudflare-workers.d.ts` (最小定義。build 時に `.cloudflare/types/index.d.ts` が生成されるが、runtime 型全体を含み DOM lib と衝突するため使わない)
- 環境変数: `SYSTEM_NOSTR_PRIVKEY` (hex, 必須) / `YOUTUBE_API_KEY` (アプリとしては任意だが、宣言済みなので deploy 先の各 Worker に secret として存在しないと `cf deploy` が失敗する。実キーが無ければ空でない placeholder でよい) — `cloudflare.config.ts` で `bindings.secret()` として宣言 (値は書かない)。値は `.dev.vars` (ローカル) / `wrangler secret put` または `cf` (Worker の secret)。宣言していない secret はローカルの Worker に渡らない
- `UNSAFE_ALLOW_PRIVATE_IPS` は E2E 専用。`cloudflare.config.ts` で `mode === 'e2e'` のときだけ宣言し、値は `playwright.config.ts` が書く gitignore 済み `.dev.vars.e2e` から入る。deploy 可能な mode や Worker の secret には絶対に入れない

### Nostr Layer

- `src/shared/nostr/client.ts`: Singleton `getRelaySession()` with Auftakt relay verifier
- `src/shared/nostr/events.ts`: Event builders for kind:1111 (comment), kind:7 (reaction), and kind:17 (content reaction)
- `buildComment` / `buildReaction` は `relayHint` パラメータを受け付け、e-tag / p-tag に relay hint を埋め込む (NIP-22/NIP-25 準拠)
- `src/shared/nostr/events.ts` にないイベント: kind:3 (follows.svelte.ts), kind:10000 (mute.svelte.ts), kind:10002 (relays.svelte.ts), kind:10003 (bookmarks.svelte.ts), kind:39701 (src/server/api/podcast.ts)
- `src/shared/nostr/event-db.ts`: IndexedDB-based event cache (`idb` wrapper)
- `src/shared/nostr/relays.ts`: Default relay list
- `src/shared/nostr/user-relays.ts`: `relays-config.ts` への legacy alias。production import は 0、`user-relays.test.ts` の alias coverage のみ残存
- `src/shared/nostr/publish-signed.ts`: Pre-signed event publish via `relaySession.cast()` + pending queue
- `src/shared/nostr/cached-query.svelte.ts`: IndexedDB → リレーの2段フォールバック単一イベント取得 (`cachedFetchById`)。`FetchedEventFull` 型、null TTL キャッシュ、`invalidateFetchByIdCache()` (削除時キャッシュ無効化)、`invalidatedDuringFetch` (fetch 中削除のキャッシュ再汚染防止)
- `src/shared/nostr/cached-query.ts`: `cached-query.svelte.ts` への legacy alias。production/test import ともに cutover 済みで retire-ready
- Signing: `nip07Signer()` from Auftakt relay adapter (delegates to `window.nostr`)

### ncontent (Resonote-specific)

`ncontent1...` は Resonote 独自の bech32 エンコーディング。NIP-19 標準外。

- TLV 構造: Type 0 = ContentId 文字列 (`platform:type:id`)、Type 1 = relay URL (複数可)
- Encode: `src/shared/nostr/helpers.ts` の `encodeContentLink()`
- Decode: `src/shared/nostr/helpers.ts` の `decodeContentLink()`
- 用途: share URL 生成 (`sharing/domain/share-link.ts`)、content-parser での本文パース、route resolver
- 他クライアントでは decode 不可。Resonote 内部専用

### Podcast/Audio Resolution Flow

- NIP-B0 (kind:39701) ブックマークで URL→guid マッピング
- フィード解決時に全エピソードの署名済みブックマークを生成
- クライアントが `relaySession.cast()` で publish (署名済みイベントは再署名されずそのまま通る)
- NIP-B0 bookmark の `content` フィールドにエピソード description を格納 (1000文字上限)
- 音声直 URL: IndexedDB → Nostr d タグ検索 → API auto-discovery の3段フォールバック
- guid 解決時: SvelteKit `replaceState` (`$app/navigation`) で URL 書き換え + `addSubscription` でコメントマージ

### Subscription Pattern

Comments use Auftakt relay backward/forward request pattern:

- **Backward**: Fetch past events, call `over()` on completion
- **Forward**: Real-time subscription for new events
- Merged with `uniq()` operator for deduplication
- `addSubscription()` で追加タグの並行購読をマージ可能
- relay request `emit()` はフィルタ配列を受け付ける — 1 REQ に複数フィルタ = 1 subscription slot (NIP-11 `max_subscriptions` 節約)

### State Management

Svelte 5 `$state` runes are used in owner modules, not in a central store directory:

- `src/shared/browser/auth.svelte.ts`: Login state via nostr-login `nlAuth` events
- `src/shared/browser/player.svelte.ts`: Playback state + `resetPlayer()` on navigation
- `src/shared/browser/profile.svelte.ts`: User profile (kind:0) cache
- `src/shared/browser/follows.svelte.ts`: Follow list (kind:3) state
- `src/shared/browser/relays.svelte.ts`: Relay connection status
- `src/shared/browser/emoji-sets.svelte.ts`: Custom emoji set management
- `src/shared/browser/extension.svelte.ts`: Browser extension mode state + postMessage listener
- `src/features/comments/ui/comment-view-model.svelte.ts`: Per-content comment subscription + additional tag merge + orphan parent fetch (`fetchOrphanParent`, `placeholders`)。relay hint は `Comment.relayHint` フィールドに保持 (取得元 relay の `packet.from`)
- `src/features/comments/ui/comment-profile-preload.svelte.ts`: CommentList の profile preload helper
- `src/lib/stores/`: 削除済み

### Residual Policy

- `src/lib/components/` に置いてよいのは presentational component と component-local helper だけ
- `src/shared/i18n/*` が翻訳 API の唯一の公開面
- `src/shared/browser/{locale,toast,dev-tools,emoji-mart}.ts` が UI-support browser ownership の公開面
- `src/lib/stores/` は削除済み。再作成しない
- `src/web/routes/*` の `ConfirmDialog` binding は thin facade として許容する

### Refactoring Docs

- Auftakt 移行およびリファクタリングは完了済み。現行の構造判断はこの CLAUDE.md を正とする
- interop retirement の完全性は `pnpm run check:auftakt-migration -- --proof` で検証可能。この proof が唯一の authoritative machine-checkable gate
- 過去の計画書は参照不要。構造方針の変更はこの CLAUDE.md を直接更新すること

### VirtualScrollList

- `src/lib/components/VirtualScrollList.svelte`: 自前仮想スクロール (外部ライブラリは Svelte 5.53 と互換性なし)
- Prefix sum (累積高さ配列) + binary search で O(log n) の visible range 算出
- ResizeObserver + 高さキャッシュで動的高さ対応、adaptive frozen estimate で安定性確保
- `scrollToIndex()` / `isAutoScrolling()` API。CommentList が timed/general 両セクションで使用
- Playbook (`/playbook`) にデモあり (dev only — prod では 404): 再生エミュレーション、auto-add、FPS 表示

## Testing

- Unit: vitest (`src/**/*.test.ts`)
- E2E: Playwright (`e2e/*.test.ts`, Chromium, build+preview on :4173)
- Structure guard: `src/architecture/structure-guard.test.ts` が legacy store / i18n runtime import の再流入を止める
- `pnpm check:structure` を通常の検証セットに含める
- `pnpm graph:imports:summary` で依存方向の崩れを確認できる
- `pnpm perf:bundle:summary` で build 後の bundle 変化を確認できる
- IndexedDB テストは `fake-indexeddb/auto` を import
- relay adapter/client は `vi.mock()` でモック
- relay 統合テスト: `@ikuradon/tsunagiya` MockPool で WebSocket モック + Auftakt signing helpers で有効署名生成
- 統合テストのリレー URL は `.test` TLD を使用 (`wss://relay1.test` 等) + `vi.mock('./relays.js')` で `DEFAULT_RELAYS` を差し替え。MockPool 障害時も実リレーに漏洩しない
- E2E テストのリレー: `VITE_DEFAULT_RELAYS` でビルド時に `.test` TLD URL を注入し、MockPool にも同じ URL を登録。バンドルの `var Tsunagiya` は `window.Tsunagiya` に書き換えて inject (Playwright `addInitScript` は関数スコープで wrap するため `var` が `window` に昇格しない)
- E2E 認証フロー: tsunagiya ブラウザバンドル (`pretest:e2e` で自動生成) + `window.nostr` mock + `nlAuth` DOM イベント
- `client.ts` の `disposeRelaySession()` でテスト間のシングルトンリセット
- component-local helper でも壊れやすい orchestration は単体テストを持つ
  - `src/lib/components/audio-embed-view-model.test.ts`
- feature UI の view model テスト:
  - `src/features/comments/ui/comment-list-view-model.test.ts`
- shared nostr テスト:
  - `src/shared/nostr/cached-query.test.ts` (TTL, invalidate, fetch dedup)
- Codecov: `require_changes: true` のため、カバレッジ変化のない PR にはコメントが付かない
- ESLint: テストファイル (`*.test.ts`) では `@typescript-eslint/require-await` を off。Mock 関数は `async` でもインターフェース準拠のために `await` 不要なケースが多い

## Deployment

- **Hosting**: Cloudflare Workers (static assets + Worker)。ビルドは adapter-cloudflare 10 の Build Output (`.cloudflare/output/v1/`)。本番ドメイン `resonote.cc` は Worker `resonote` の Custom Domain (旧 Pages project は rollback 用に削除まで残す)
- **CI**: GitHub Actions (`ci.yml`) — lint-and-check + audit + test + e2e + build-extension (parallel) → deploy。Node.js 24
- **Deploy trigger**: Push to `main` → staging (Worker `resonote-staging`), `v*` tag → production (Worker `resonote`)。どちらも `pnpm build` 後に `pnpm exec cf deploy --prebuilt --mode production` (cf は exact pin の devDependency)。対象 Worker は `CLOUDFLARE_CI_OVERRIDE_WORKER_NAME` で固定し、`CLOUDFLARE_ACCOUNT_ID` が空なら cf を呼ぶ前に失敗させる (空だと cf がアカウントを自動選択しうるため)。`--force` は付けない: traffic split (gradual deployment) が有効、または dashboard 側で競合する変更があると CI では止まるので、Cloudflare 側で解消して job を re-run する。Worker は dashboard ではなく `wrangler secret put` で作ること。`publish-extension` は `deploy-production` 成功後のみ。`resonote.cc` は Worker `resonote` の Custom Domain。production build だけ `DEPLOY_TARGET=production` を付け、`cloudflare.config.ts` が `workersDev: false` / `previewUrls: false` / `domains: ['resonote.cc']` を足す。cf は CI で既存の DNS record / origin を上書きし、Worker の custom domain 一覧を `domains` で丸ごと置き換えるので、`resonote` に付ける hostname は全部 `domains` に書くこと。staging / preview build には絶対に付けない
- **Preview deploy**: `preview-build.yml` が `CLOUDFLARE_PREVIEW_BUILD=true pnpm build` で Preview Build Output を作り `preview-worker` artifact (`v1/...`) として upload → `preview-deploy.yml` が deploy。内部 PR は自動。fork PR は自動では deploy されず、maintainer がレビューした head の完全な SHA を指定して main の workflow を手動実行する (`gh workflow run preview-deploy.yml -f pr_number=<N> -f head_sha=<40 桁 SHA>`)。`preview-cleanup.yml` で PR クローズ時に自動削除
- **Secrets**: Worker ごとに `wrangler secret put <NAME> --name <worker>` (または `cf`) で設定。Pages の secret は引き継がれない。`cloudflare.config.ts` で宣言した `SYSTEM_NOSTR_PRIVKEY` と `YOUTUBE_API_KEY` は、deploy 先の各 Worker (staging / production) に両方とも最初の deploy 前から存在している必要がある (`YOUTUBE_API_KEY` は空でない placeholder 可)
- **Branch protection**: main への直接 push 禁止 (GitHub Ruleset)。PR 経由のみ。CI (lint + test + e2e) パス必須

## Issue Tracking

- GitHub Issues + マイルストーン (v0.0.1, v0.0.2 等) で管理。ラベル: `security`, `performance`, `a11y`, `ux`, `testing`, `code-quality`, `bundle-size`, `feature`
- PR / task / feature / bug template でも ownership と perf impact を確認する

## Key Decisions

- SPA mode (`ssr = false`, `prerender = false`) — Nostr requires client-side WebSocket
- SPA fallback は Worker が担う: `cloudflare.config.ts` の `assets.notFoundHandling: 'none'` で未一致パスは Worker に来て、hooks.server.ts が shell に CSP を付ける (`single-page-application` にすると shell が asset から直接返り CSP が付かない)。`/api/*` は `runWorkerFirst`
- `sveltekit({ files: { routes: 'src/web/routes', appTemplate: 'src/web/app.html' } })` (`vite.config.ts`) — Web/Extension directory separation
- `noBanner: true` in nostr-login init — manual login UI via `launch()`
- Auftakt verifier is mandatory
- `resonote:seek` イベントの detail キーは `positionMs` (ミリ秒) に統一
- ページ遷移時に `resetPlayer()` で再生状態をクリア
- `import.meta.env.DEV` で開発時のみ表示する UI (DEV シークパネル等)
- `.wrangler/` / `.cloudflare/` を ESLint ignore に追加 (ビルドキャッシュ・生成物が lint エラーになるため)
- 孤児リプライ（親が未取得/削除済み）はプレースホルダー (`PlaceholderComment`) で表示。状態遷移: loading → not-found/deleted。`fetchOrphanParent` は `fetchedParentIds` で dedup、`deletedIds` チェックで即時 deleted 判定、fetch 後の `deletedIds` 再チェックでレース対応

## Gotchas

- `@sveltejs/adapter-cloudflare` は 10.x (Workers 前提。9.0.0 で Pages サポート削除)。依存の `@cloudflare/vite-plugin` 2.2.x / `@cloudflare/config` 1.3.x は stable を解決していることを lockfile で確認すること。`cf` CLI は exact pin (`cloudflare.config.ts` の `cf/config` と deploy で使用)
- `cloudflare.config.ts` の bindings / compatibility flags / assets / mode を変えたら `.github/preview-deploy/expected-preview-worker.json` (preview-deploy の検証用期待値) も同じ PR で更新すること。ずれると PR preview の deploy は fail closed で止まる
- `wrangler.toml` は廃止。Worker 名・compatibility date/flags・assets 設定は `cloudflare.config.ts` が正。Build Output の `worker.config.json` / `config.json` は adapter が生成する
- `_headers` (プロジェクトルート) は adapter が Build Output の assets にコピーし、`/_app/*` (no-cache) と `/_app/immutable/*` (`! Cache-Control` + immutable) を自動追記する。`/_app/immutable/*` を `_headers` に手書きしないこと (二重定義になる)
- `tsconfig.json` は `$app/tsconfig` (`node_modules/$app/tsconfig.json`、`svelte-kit sync` が生成) を extends し、`include`/`exclude` を自前で持つ。`.svelte-kit/tsconfig.json` は Kit 3 で生成されない。service worker (`src/service-worker.ts`) は exclude
- `hooks.server.ts` の `resolve(event)` は immutable headers の Response を返すことがある → ヘッダーは `new Response(body, response)` のコピーに付与する (`withHeaders()`)
- `vite.config.ts` の `dynamicCompileOptions` は `node_modules` に legacy mode を強制しないこと (Kit 3 の runtime component は runes 専用で build が落ちる)
- Kit 3 で `$app/environment` → `$app/env`、`$service-worker` → `$app/manifest` + `$app/env` + `$app/paths`、`Handle` 型は `@sveltejs/kit/hooks`、`page.url` は `ReadonlyURL` (`new URL(page.url.href)` でコピー)

- CSP テスト: `pnpm build && pnpm preview --port 8788` (`vite preview` がローカル workerd で Worker + assets + `_headers` を再現) + `cloudflared tunnel --url http://localhost:8788` で本番同等テスト可能 (localhost は CSP を無視しがち)
- CSP `script-src` にはワイルドカードサブドメイン (`*.spotify.com` 等) を使用。プロバイダーが CDN サブドメインにリダイレクトするため個別指定は漏れやすい
- CSP `script-src` の `'unsafe-eval'` は `@konemono/nostr-login` が内部で動的コード評価を使用するため必要。ライブラリが改善したら除去し、`pnpm build && pnpm preview` + cloudflared tunnel で CSP 動作を確認する
- CSP `style-src` の `'unsafe-inline'` は SvelteKit + Tailwind CSS v4 で実質必須
- NIP-05 の `isUnsafeDomain()` は IPv6 アドレス (bracket-wrapped / colon-containing) を全拒否する。ブラウザ fetch で IPv6 ドメインの NIP-05 検証は実質不要なため意図的
- SPA ナビゲーション時に iframe が先に DOM から消え、widget の cleanup (`destroy()`, `unbind()`) で `postMessage` が null に対して呼ばれる → `try-catch` で囲む
- `_headers` (プロジェクトルート) は静的アセットにのみ適用される。Server API のレスポンスヘッダーは Hono ミドルウェアで制御
- `/_app/immutable/` のチャンクはコンテンツハッシュ付き → immutable キャッシュ設定済み。Resonote 側コード変更でもハッシュが変わりうる
- 新しい embed プロバイダー追加時は `_headers` (プロジェクトルート) の CSP `frame-src` / `script-src` も更新すること
- Nostr イベント由来の画像 URL は `sanitizeUrl()` (`src/shared/utils/url.ts`) でスキーム検証すること
- `pnpm dev` (`vite dev`) / `pnpm preview` (`vite preview`) は `@cloudflare/vite-plugin` が `cloudflare.config.ts` と `.dev.vars` (`.dev.vars.<mode>` 優先、無ければ `.env*` と process env) から bindings を作るため `/api/*` はそのまま動く。`vite preview` は build 時の mode (`config.json` の `buildContext.mode`) の `.dev.vars.<mode>` を読む
- Spreaker `widgets.js` は SPA 再ナビゲーション時に再走査しない → script remove+re-add が必要
- SoundCloud embed は permalink URL を受け付けない → oEmbed API で api.soundcloud.com URL に解決
- Podbean `PB.Widget.Events.READY` は文字列リテラル (プロパティアクセスではない)
- Podbean `seekTo()` は実際は秒単位 (ドキュメントはミリ秒と記載)
- Podbean `getDuration()` は再生前に NaN を返す → PLAY イベント後に取得
- relay fetches treat EOSE/timeout explicitly → 手動 subscribe + timeout
- Hex/Bech32 helpers are provided by `@auftakt/core`
- Svelte 5 の `$effect` 内で `store` を読むと依存追跡される → `untrack()` で回避
- Auftakt relay `send()`/`cast()` は署名済みイベントをそのまま publish 可能
- Svelte 5.53 では npm の `.svelte` ソース配布ライブラリが `$props is not defined` で失敗する場合あり (svelte-virtuallists, @josesan9/svelte-virtual-scroll-list, @tanstack/svelte-virtual で確認)
- `player.position` は再生中 250-500ms ごとに更新される → `$effect` 内で直接使う場合、同一結果のガード (前回値比較) を入れないと下流の処理が毎秒 2-4 回無駄に走る
- コメント/リアクション/削除のサブスクリプションは `#I` (大文字) フィルタを使用。他クライアントの `I` タグなしイベントは取得しない設計 (Resonote 独自のコンテンツスコープ)
- Svelte 5 `$state<Set>` は in-place `.add()`/`.delete()` で reactivity がトリガーされない → `deletedIds = new Set(deletedIds)` で再代入が必要
- `getFollows().follows` は `Set<string>` → `.length` ではなく `.size` を使う
- `static/icon.svg` がマスター SVG。PNG は `rsvg-convert -w 512 -h 512 static/icon.svg -o static/icon-512.png` で再生成 (ImageMagick はグラデーション非対応)
- `app.html` のスプラッシュ SVG は `icon.svg` の inline 埋め込み。アイコン変更時は両方更新すること
- OGP の `og:url` / `og:image` は `resonote.cc` を使用 (prod ドメイン)。staging は `resonote-staging.<subdomain>.workers.dev`、PR preview は `resonote-preview` Worker の Preview (`resonote.pages.dev` は旧 Pages staging。`deploy-env.ts` は Pages project を削除するまで Pages/Workers 両方のホスト名を判定する)
- `cachedFetchById` は fetch 中に `invalidateFetchByIdCache` が呼ばれると `invalidatedDuringFetch` Set でキャッシュ書き込みをスキップする。新規キャッシュ利用コードを書く際はこのパターンを維持すること
- `$effect` 内で `options.getComments()` 等のリアクティブ getter を呼ぶと二重追跡される → `untrack()` でラップして依存を限定する
- Svelte 5 `{@const}` は `{#snippet}` / `{#if}` / `{#each}` 等のブロック直下にしか置けない。`<div>` 内に置くとコンパイルエラー
- PR review comment への返信は `gh api repos/{owner}/{repo}/pulls/{pr}/comments/{id}/replies` を使う。`gh pr comment` は issue comment を作成するため review thread に紐づかず二重投稿になる
- `gh pr view --json comments` の `author.login` は `"github-actions"` を返す（`"github-actions[bot]"` ではない）。bot コメント検索は `startswith("github-actions")` を使うこと
- Vite 8 では `build.rollupOptions` は deprecated → `build.rolldownOptions` を使う（`vite.config.extension.ts` で使用）
- アプリ内モジュールのエラーログは `createLogger` (`src/shared/utils/logger.ts`) を使用。`console.error/warn` は extension context と logger.ts / error-handler.ts のみ許可
