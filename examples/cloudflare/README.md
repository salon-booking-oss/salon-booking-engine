# Cloudflare Workers + D1 で動かす

`examples/line-booking` の予約サーバーを、そのまま Cloudflare Workers で動かします。保存先は D1 です。
サーバーの常時起動は要りません。定期処理（自動確定・リマインド・通知の再送）は cron トリガーで動きます。

## 中身

| ファイル | 役割 |
| --- | --- |
| `worker.mjs` | Workers の入口 `createWorker({ config, extension })`。予約サーバーを `cloudflare:node` で受けます |
| `../../src/store/d1.cjs` | D1 の保存アダプタ。1つの表に文書を JSON で保存し、楽観ロック（D1 の batch は全部成功か全部取り消し）で二重予約を防ぎます |
| `d1-schema.sql` | 表の作成（起動時にも自動で作ります） |
| `unavailable.cjs` | Workers で動かないパッケージ（firebase-admin・nodemailer・@anthropic-ai/sdk）の代わり。`[alias]` で使います |

## お店のリポジトリに置くもの

`package.json`：

```json
{
  "private": true,
  "dependencies": { "salon-booking-engine": "github:salon-booking-oss/salon-booking-engine#<コミット>" },
  "devDependencies": { "wrangler": "^4" }
}
```

`worker.mjs`：

```js
import { createWorker } from 'salon-booking-engine/examples/cloudflare/worker.mjs';
import config from './config.json';
// import extension from './my_extension.cjs';   // お店独自の質問・ルールがあれば
export default createWorker({ config /*, extension */ });
```

`wrangler.toml`：

```toml
name = "my-salon-booking"
main = "worker.mjs"
compatibility_date = "2025-12-01"
compatibility_flags = ["nodejs_compat"]

[assets]
directory = "node_modules/salon-booking-engine/examples/line-booking/public"
binding = "ASSETS"
run_worker_first = true      # 画面もすべて予約サーバーを通す（ヘッダーとURLの扱いを同じにする）
html_handling = "none"

[[d1_databases]]
binding = "DB"
database_name = "my-salon-booking"
database_id = "（wrangler d1 create の出力）"

[triggers]
crons = ["*/5 * * * *"]      # 5分ごとの定期処理

[vars]
PUBLIC_URL = "https://my-salon-booking.<アカウント>.workers.dev"

[alias]
"firebase-admin/app" = "./node_modules/salon-booking-engine/examples/cloudflare/unavailable.cjs"
"firebase-admin/firestore" = "./node_modules/salon-booking-engine/examples/cloudflare/unavailable.cjs"
"nodemailer" = "./node_modules/salon-booking-engine/examples/cloudflare/unavailable.cjs"
"@anthropic-ai/sdk" = "./node_modules/salon-booking-engine/examples/cloudflare/unavailable.cjs"
```

## 手順

```sh
npm install
npx wrangler login
npx wrangler d1 create my-salon-booking          # 出てきた database_id を wrangler.toml に書く
npx wrangler secret put CANCEL_SECRET            # 32文字以上のランダムな文字列
npx wrangler secret put ADMIN_PASSWORD           # 管理画面の合言葉
npx wrangler secret put RESEND_API_KEY           # メールを送る場合（下記）
npx wrangler deploy
```

手元で試すとき：`.dev.vars` に `CANCEL_SECRET=...` などを書き、`npx wrangler dev`（D1 も手元に作られます）。
定期処理は `npx wrangler dev --test-scheduled` で起動し、`/__scheduled` を開くと1回動きます。

## Node のサーバーとの違い

- **メール**：Workers は Gmail の SMTP を使えません。Resend の HTTP API で送ります。
  `RESEND_API_KEY`（secret）と `MAIL_FROM`（Resend で認証したドメインの送信元アドレス）を設定します。
  `OWNER_EMAIL` は店主への通知の宛先で、お客様からの返信先にもなります。
- **AI受付**：Gemini と OpenAI は使えます（HTTP で呼ぶため）。Claude（`@anthropic-ai/sdk`）は Workers 版では外しています。
- **データ**：`DATA_FILE` と Firestore は使いません。D1 の中身は `npx wrangler d1 export` で書き出せます。
