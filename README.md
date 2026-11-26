# salon-booking-engine

美容室・サロン向けの予約エンジンです。メニュー、料金、所要時間、営業日を **JSONの設定ファイルに書くだけ** で、次のことができます。

- 空き時間の計算（30分刻み＋前の予約の終了時刻からの「隙間埋め」）
- メニューの組み合わせ規則（「カット＋シェービング」へのまとめ、同時に受けられない組み合わせ、セット割、組み合わせ専用の所要時間）
- 長さで料金と時間が変わるメニュー、「〜円」の幅がある料金
- 定休日、第1・第3日曜休みのような休み、臨時休業・臨時営業、当日予約の締切
- **二重予約しない保存**（同じ枠を同時に押されても1件だけ成功）
- **同じ予約が2回入らない再送**（通信が切れて再送しても1件）
- 店側の承認制（承認待ち → 開始1時間前に自動確定）
- お客様のキャンセル用リンク、店側の日時変更（古い画面からの上書きを防ぐ版管理）
- LINE（LIFF）から予約して、確定メッセージをLINEで送るサンプル

依存パッケージはありません（Node.js 20以上）。保存先は付属のメモリ保存か、Firestoreです。

## 5分で動かす

```sh
git clone <this repository>
cd salon-booking-engine
npm test                                  # 全テスト

cd examples/line-booking
cp .env.example .env
# .env の CANCEL_SECRET に32文字以上のランダム文字列を入れる
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
node server.cjs
# → http://localhost:8080 を開く
```

サンプルの店は架空の「サンプル美容室」です（[examples/sample-salon/config.json](examples/sample-salon/config.json)）。

## 自分の店の設定を書く

設定の全項目は [docs/config.md](docs/config.md) にあります。最小の例：

```json
{
  "salon": { "name": "わたしの店", "timeZone": "Asia/Tokyo" },
  "businessHours": {
    "weekly": {
      "sun": { "open": "10:00", "close": "18:00" }, "mon": null,
      "tue": { "open": "10:00", "close": "19:00" }, "wed": { "open": "10:00", "close": "19:00" },
      "thu": { "open": "10:00", "close": "19:00" }, "fri": { "open": "10:00", "close": "19:00" },
      "sat": { "open": "10:00", "close": "19:00" }
    }
  },
  "menus": [
    { "id": "cut", "name": "カット", "priceYen": 4000, "durationMinutes": 60 }
  ]
}
```

## コードから使う

npmには未公開なので、cloneしたフォルダを `require` してください。

```js
const { createBookingService, createMemoryStore } = require('./salon-booking-engine');

const svc = createBookingService({
  config: require('./config.json'),
  store: createMemoryStore(),            // 本番は createFirestoreStore（下記）
  cancelSecret: process.env.CANCEL_SECRET,
  hooks: {
    // 予約が保存された「後」に呼ばれる。LINE・メール通知はここで。失敗しても予約は消えない。
    onCommitted: async event => { /* event.type: created / cancelled / rescheduled / approved / rejected / auto_confirmed */ }
  }
});

const days = await svc.availability({ menuIds: ['cut'], startDate: '2026-12-01', days: 7 }, { kind: 'customer' });
const out = await svc.create({
  requestId: 'web-3f6c...',               // 画面を開いたときに1回だけ作るID。再送でも同じものを送る
  menuIds: ['cut'], date: '2026-12-01', time: '11:00',
  customer: { name: '山田 花子', phone: '090-1234-5678' }
}, { kind: 'customer' });
// out.ok, out.reservation, out.cancelToken
```

店側の操作は `{ kind: 'store', staffId: '...' }` で呼びます。店側は10分刻みで自由に入れられ、重なり・営業時間外などは警告として返り、`force: true` で確定します。

| 関数 | 内容 |
|---|---|
| `availability({menuIds, variants, startDate, days}, actor)` | 日ごとの空き時間・料金・所要時間 |
| `create(input, actor)` | 予約（店側は `kind: 'block'` で休憩などの枠も） |
| `reschedule(input, store)` | 日時・メニュー変更（`expectedRevision` 必須） |
| `cancel(input, actor)` | お客様は `cancelToken`、店は `expectedRevision` |
| `approve` / `reject` | 承認制のとき |
| `autoConfirmDue()` | 承認待ちの自動確定。cronなどから定期的に呼ぶ |
| `setSpecialDay({date, value}, store)` | 臨時休業 `{closed:true}`・臨時営業 `{open, close}` |
| `listReservations({from, to}, store)` / `getReservation(id, actor, token)` | 一覧・詳細 |

評価だけ使いたい場合は `createEvaluator(normalizeConfig(config)).evaluate(request, snapshot, 'customer')` で、保存なしの純粋関数として使えます。

## Firestoreに保存する

```js
const { getFirestore } = require('firebase-admin/firestore');
const { createFirestoreStore } = require('./salon-booking-engine');
const store = createFirestoreStore({ db: getFirestore(), root: 'salons/my-salon' });
```

`firebase-admin` は利用側で入れてください。ドキュメントは `<root>/reservations`、`<root>/days`、`<root>/operations`、`<root>/settings` に保存されます。

## LINE（LIFF）サンプル

[examples/line-booking](examples/line-booking) は、同じ画面をWEBでもLINEの中（LIFF）でも使えるサンプルです。

- `.env` に `LIFF_ID` を入れると、LINEの中で開いたときにLINEログインし、IDトークンをサーバーで検証してからLINEユーザーと予約をひも付けます（ブラウザから送られたユーザーIDは信用しません）。
- `LINE_CHANNEL_ACCESS_TOKEN` を入れると、予約確定・キャンセルなどをLINEで送ります。
- キャンセルリンクはURLの `#` 以降に入るので、サーバーのアクセスログに残りません。

本番で使うときは、HTTPSで公開し、保存先をFirestoreにしてください。`.env` やトークンは絶対にGitに入れないでください。

## 設計のポイント

- **二重予約しない理由**：予約の作成・変更・取消は、その日の `days/{日付}` を読んで評価し、同じドキュメントに書き戻すトランザクションで行います。同じ日の操作が同時に来ると片方がやり直しになり、やり直し時には先に入った予約を見て判定します。
- **再送で2件入らない理由**：書き込みと同時に `operations/{requestId}` を保存します。同じIDで同じ内容が来たら前回の結果を返し、同じIDで違う内容なら拒否します。
- **通知は保存の後**：LINEやメールはトランザクションの外（`hooks.onCommitted`）で送ります。トランザクションのやり直しで通知が二重に飛ぶことがありません。

## ライセンス

MIT
