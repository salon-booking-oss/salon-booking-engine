# salon-booking-engine

AIに指示すれば、自分の店用になるLINE・WEB予約システムです。個人経営の美容室・フリーランス美容師向けで、スタッフを雇っていない、ひとりで回すお店を前提にしています（同時に受けるのは1件。設定で増やせます）。

ChatGPTやClaudeに指示文を貼ると、AIが「ホームページを作るか／AI受付を使うか／カルテを使うか」を聞き、お店のコンセプトとメニューから設定ファイルを書きます。それを置くだけで、あなたの店のメニューで空き時間を出し、二重予約しないで予約を保存します。

- 予約ページ：WEBとLINE（LIFF）から予約・キャンセル
- ホームページ（選べる）：コンセプト・メニュー・料金・営業時間・アクセスを、予約と同じ設定から自動で作る
- AI受付（選べる）：お客様がLINEのトークで話しかけると、Claudeが空き時間を調べて予約・変更・キャンセルを受け付ける。返事の下に「予約する／予約の確認／予約の変更／予約のキャンセル」のボタンが出る（確認とキャンセルはAIを使わずに答えるので利用料がかからない）。空きや料金は必ずこのシステムで調べ、予約・変更・キャンセルはお客様が確認の返事をしてから行う。APIキーはお店のものを使い、利用料はお店側にかかる。トークではなく専用のチャット画面（LIFFの `/booking.html/ai`、リッチメニューから開く）だけでAIに答えさせることもできる（設定 `"ai": {"talk": false}`。トークはお店が手で返す用に残る）。Gemini は `GEMINI_VERTEX_PROJECT` を入れると Vertex AI 経由（Google Cloud の後払い・クレジット）でも使える
- カルテ（選べる）：お客様ごとの予約履歴と施術メモをお店の管理画面で見る。LINE連携のお客様には、カルテからLINEで個別メッセージも送れる
- お店用の管理画面：予約一覧・承認・キャンセル・臨時休業
- 物販（選べる）：シャンプーなどの店販品を、LINEから注文してもらってお店で渡す（`features.retail`）。商品と写真は管理画面の「物販」で登録し、「受付を始める」までお客様には見えない。支払いはお店で受け取り時。注文が入ると店主に通知、「お渡し準備OK」にするとお客様にLINEで1回お知らせ。LIFFでは `/booking.html/shop.html` を開く。取り置き日数・1日の注文数・返品の決まり・特定商取引法の表記ページは `retail` で設定（例：`{"holdDays": 30, "dailyLimitPerUser": 3, "legalUrl": "https://…"}`）。商品写真はバックアップに含めない

- 必要なもの：Node.js 20以上（予約の中心部分は依存パッケージなし。Firestore保存とAI受付を使うときだけ `npm install`）
- デモ：架空の店「テストヘア」の入口ページと予約画面を、サーバーなしで試せます（GitHub Pages、実際には予約されません）。手元では `node scripts/build-demo.cjs` で `demo-dist/` に出力
- テスト：`npm test`
- サンプルの店の設定：`examples/sample-salon/config.json`
- 設定ファイルの確認：`npm run check-config -- <設定ファイル.json>`（エラーが出たら、その文をそのままAIに貼れば直してもらえます）

## 導入（無料）

- 用意するもの：パソコン、Googleアカウント、クレジットカード（Google Cloud の登録用。ひとりのお店の予約の量なら無料枠に収まる見込みで、予算アラートも自動で設定します）
- 手順：
  1. https://console.cloud.google.com/billing/create を開き、クレジットカードを登録する
  2. https://shell.cloud.google.com/ を開く
  3. 次の1行を貼って Enter を押す

```bash
git clone https://github.com/salon-booking-oss/salon-booking-engine.git ~/salon-booking-engine 2>/dev/null; bash ~/salon-booking-engine/install.sh
```

  4. 聞かれたこと（店名・合言葉など）に答える

- 終わったら：店舗画面の「設定」でメニュー・営業時間・定休日を自分の店に直します。LINE でも予約を受けるなら `bash ~/salon-booking-engine/install-line.sh`、Gmail をあとで足すなら `bash ~/salon-booking-engine/install-mail.sh`、更新するときは `bash ~/salon-booking-engine/update.sh` を実行します
- 途中で止まったら、同じ1行をもう一度貼れば続きから進みます。エラーが出たら、出た文をそのまま ChatGPT や Gemini などのAIに貼って聞けば大丈夫です
- AI受付（LINEのトークでAIが予約を受ける機能）はインストールではオフになっています。使うには AI の会社の APIキーと利用料が別途かかります

## ライセンス

MIT
