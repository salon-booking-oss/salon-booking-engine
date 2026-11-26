# 設定ファイル（config.json）リファレンス

例：[examples/sample-salon/config.json](../examples/sample-salon/config.json)。間違いがあると、起動時に `invalid_config: <どこが悪いか>` で止まります。

## salon

| 項目 | 既定 | 内容 |
|---|---|---|
| `name` | `"Salon"` | 店名。LINEメッセージや画面の見出しに使う |
| `timeZone` | `"Asia/Tokyo"` | 店の時間帯。「今」の判定だけに使う。サーバーがどこにあっても同じ結果になる |

## booking

| 項目 | 既定 | 内容 |
|---|---|---|
| `slotMinutes` | 10 | 時刻と所要時間の最小単位。メニューの所要時間はこの倍数にする |
| `customerStartIntervalMinutes` | 30 | お客様が選べる開始時刻の間隔 |
| `gapFill` | true | 既存予約の終了時刻（例 12:40）も開始時刻として出す |
| `capacity` | 1 | 同時に受けられる予約数（席・スタッフ数） |
| `maxDaysAhead` | 90 | 何日先まで予約できるか |
| `customerCancelMinutesBefore` | 0 | お客様がWEBでキャンセルできる期限（開始の何分前まで）。1440なら前日の同時刻まで |
| `sameDay.enabled` | true | 当日予約を受けるか |
| `sameDay.leadMinutes` | 60 | 当日は今から何分後以降の開始だけ受けるか |
| `approval.enabled` | false | お客様の予約を「承認待ち」にするか |
| `approval.autoConfirmMinutesBefore` | 60 | 承認待ちを開始の何分前に自動確定するか。これより直前の予約は即確定 |

## businessHours

```json
"weekly": { "sun": {"open":"10:00","close":"18:00"}, "mon": null, ... },
"closedRules": [ { "weekday": "sun", "weeksOfMonth": [1, 3] } ],
"specialDays": { "2026-12-31": { "closed": true }, "2027-01-03": { "open": "12:00", "close": "17:00" } }
```

- `weekly`：7曜日すべて書く。定休日は `null`。
- `closedRules`：第n○曜日の休み。`weeksOfMonth` の1は1〜7日、2は8〜14日。
- `specialDays`：日付ごとの臨時休業・臨時営業。店側の画面から `setSpecialDay` で追加したものはデータベースに保存され、設定ファイルより優先されます。

## menus

```json
{ "id": "cut", "name": "カット", "category": "カット", "priceYen": 4000, "durationMinutes": 60 }
{ "id": "bleach", "name": "ブリーチ", "priceYen": 9000, "priceMaxYen": 15000, "durationMinutes": 120 }
{ "id": "consultation", "name": "相談", "priceYen": 0, "durationMinutes": 30, "online": false }
{ "id": "color", "name": "カラー", "variants": {
    "short": { "label": "ショート", "priceYen": 6000, "durationMinutes": 90 },
    "long":  { "label": "ロング",   "priceYen": 8000, "priceMaxYen": 10000, "durationMinutes": 120 } } }
```

| 項目 | 内容 |
|---|---|
| `id` | 英数字・`_`・`-` で40文字まで。予約データに残るので、あとから変えない |
| `priceMaxYen` | 「9,000円〜15,000円」のように幅があるとき |
| `online` | `false` ならWEB・LINEには出さず、店側だけが使える |
| `variants` | 長さなどで料金・時間が変わるとき。予約時に `variants: { "color": "short" }` で選ぶ |
| `sortOrder` | 表示順（省略時は書いた順） |

## rules（組み合わせ）

| 項目 | 例 | 内容 |
|---|---|---|
| `contains` | `{ "container": "cut_shave", "included": "cut" }` | 両方選ばれたら `included` を外す（含まれているので） |
| `normalizations` | `{ "from": ["cut","shave"], "to": "cut_shave" }` | 全部選ばれたらセットメニューに置き換える |
| `exclusions` | `["perm", "bleach"]` | 同時に受けられない組み合わせ |
| `combinationDurations` | `{ "menuIds": ["cut","color"], "durationMinutes": 130 }` | 合計ではなく専用の所要時間。残りのメニューは足し算 |
| `pairDiscounts` | `{ "a": ["cut"], "b": ["color","perm"], "discountYen": 1000 }` | aとbを1つずつ含むと割引。複数当てはまっても一番大きい割引を1回だけ |

`contains` と `normalizations` は、変化がなくなるまで繰り返し適用されます。
