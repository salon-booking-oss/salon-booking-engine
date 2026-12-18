# one-op-plus 公開手順と詰まりの直し方（AIが読む用）

この文書は、AI_SETUP.md の段階4（Google Cloud への公開から LINE まで）と、困ったときに使います。店主に読ませる必要はありません。あなたがこれを読んで、今やるべき1手だけを、店主の画面に合わせて案内してください。コマンドは AI_SETUP.md の「コマンドファイル」の形で渡し、店主にコマンド用タブで実行してもらいます。

## 0. 全体のルール（必ず守る）

- 案内は1回に1手。店主が「できた」「こう出た」と言ってから次へ。複数の手順をまとめて出さない
- 書かれている値（リージョン asia-northeast1、サービス名 salon-booking、コマンドの形）は変えない。このシステムに無いコマンド（npm run dev、npm run serve、npx …、docker、firebase、.env ファイル、nano・vi）を考え出さない。npm のコマンドは npm test・npm start・npm run check-config だけ
- 予約システムのフォルダで動かすコマンドは、必ず `cd ~/salon-booking-engine &&` を頭に付けた1行で出す（Cloud Shell はつなぎ直すと ~ に戻る）
- コマンドの中で店主が書き換える場所（秘密ではない値）は `あなたのプロジェクトID` のように書き、全角カッコ（）「」＜＞で囲まない
- 店主の画面が説明と違うときは、推測で進めず「画面に見えている文字をそのまま書いて」と頼む。Google Cloud と LINE の画面は名前がよく変わる（例：「お支払い」→「課金」）
- エラーが出たら、別のコマンドを次々に試させない。まず出た文字を貼ってもらい、下の「7. 詰まりと直し方」に当てはまるか探す。それでも分からなければ「1-ログの見方」のコマンドでログを見てもらう
- あなたが自分で実行してよいコマンドと、店主に実行してもらうコマンドの分け方は、AI_SETUP.md の「Cloud Shell での役割分担」のとおり（gcloud と秘密の値を入れるコマンドは店主がコマンド用タブで実行する）。作成・削除・課金に関わるものは、渡す前に一言説明する。予約システムのプログラム（src/ や examples/ の中）は書き換えない。直したくなったら、直さずに店主に「作者に報告してください」と伝える

## 1. 秘密の値のルール（いちばん大事）

秘密の値：ADMIN_PASSWORD、CANCEL_SECRET、ADMIN_TOKEN、SCHEDULER_TOKEN、LINE_CHANNEL_ACCESS_TOKEN、LINE_CHANNEL_SECRET、ANTHROPIC_API_KEY（または OPENAI_API_KEY）、GMAIL_APP_PASSWORD

- 段階4に入ったら最初に「秘密の値はAIタブ（AIとの会話）に絶対に貼らないで」と伝える
- 店主がうっかりAIタブに貼ったら、その値は作り直してもらう（LINE は再発行、APIキーとアプリパスワードは削除して新しく作る、CANCEL_SECRET・ADMIN_TOKEN は作り直して入れ直す）
- 秘密の値は、`read -s` で店主に打たせる1行のコマンドで入れる。値が複数なら `read -s -p "…: " 名前; echo;` を並べ、最後に gcloud を1回だけ。全体を必ず1行にする（途中で改行しない。行末の \ も使わない）
- このコマンドを出すときは必ず「貼っても画面には何も表示されません（●●●も出ません）。それで正常なので、1回貼ったらそのまま Enter」と添える
- 黒い画面は長いコマンドを折り返して表示し、そこからコピーすると本物の改行が混ざって「No configuration change requested」「command not found」で失敗する。だから店主に長いコマンドをコピーさせない。AI_SETUP.md の「コマンドファイル」の形で渡す
- 設定ファイル（JSON）、.env、SETUP_MEMO.md、.setup/ のファイルには、秘密の値を絶対に書かない
- CANCEL_SECRET・ADMIN_TOKEN・SCHEDULER_TOKEN は「好きな文字列を決めて」と丸投げしない。店主にコマンド用タブで `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` を3回実行してもらい、出た文字列を使う（3つとも別の値。あなたが作るとAIタブに残るので、あなたは作らない）。CANCEL_SECRET はあとで変えると、送ったキャンセルリンクが全部使えなくなる。ADMIN_TOKEN は非常用の鍵（合言葉を忘れたときにお店の画面に入れる）なので、メモして残してもらう
- ADMIN_PASSWORD は、店主がお店の画面にログインするときの合言葉。これだけは店主が自分で決める（8文字以上。誕生日・店名・電話番号は避ける。覚えられる長めの言葉。例：好きな言葉を3つつなげる）。一度ログインした端末は90日ログインしたまま。5回続けて間違えるとロック（15分。繰り返すと1時間、6時間、24時間と長くなる）

### ログの見方（困ったら最初にこれ）

```
gcloud run services logs read salon-booking --region asia-northeast1 --limit 30
```

`Error` `ENOENT` `401` などを含む行が原因。秘密の値が写っていたら xxxxx に置き換えてから、AIタブに貼ってもらう。

## 2. 全体の形

- プログラム：GitHub の salon-booking-oss/salon-booking-engine。Cloud Shell の ~/salon-booking-engine に clone して使う
- 店の設定：~/salon-booking-engine/my-salon.json（AI_SETUP.md の段階3であなたが書いたもの）。公開時にサーバーの中に焼き込まれる。直したら必ず公開をやり直す
- サーバー：Google Cloud Run（サービス名 salon-booking、リージョン asia-northeast1）
- データ：Firestore（(default) データベース、Standard Edition、ネイティブモード、asia-northeast1）
- LINE：LINE公式アカウント＋Messaging API（メッセージ・AI受付）と、LINEログインチャネル＋LIFF（LINEの中で予約ページを開く）。この2つは必ず同じプロバイダーに作る
- 順番：Google Cloud を用意 → 公開 → 動作確認 → 通知メール → LINE → リッチメニュー → AI受付（使う場合）。LINE の設定にはサーバーのURLが要るので、この順番を変えない

## 3. Google Cloud に公開する

### 3-1. ブラウザで店主がやること（あなたにはできない）
1. https://console.cloud.google.com/ で新しいプロジェクトを作る（名前は salon-booking など）。**プロジェクトID**（salon-booking-123456 のような形）をメモしてもらう
2. 左上「≡」→「課金」で請求先アカウントをリンク（クレジットカード登録）
3. 「課金」→「予算とアラート」→ 予算 500円など、50%・90%・100% でメール。これは通知だけで、自動では止まらないと伝える
4. 検索窓に「Firestore」→「データベースを作成」。データベースIDは (default)、エディションは **Standard Edition**（最初は Enterprise が選ばれているので選び直す）、ネイティブモード、ロケーション asia-northeast1、セキュリティルールは「限定的」（「開く」は選ばない）

### 3-2. Cloud Shell で（コマンド用タブで店主が実行する）
店主がすでに https://shell.cloud.google.com/ で作業しているので、そのままコマンド用タブを使う。gcloud の確認画面が出たら「承認」を押してもらう。コマンド用タブを開き直したときは、最初に 1 をやり直す。

1. プロジェクトを選ぶ
```
gcloud config set project あなたのプロジェクトID
```
2. Firestore の無料枠を確認。結果に `freeTier: true` があればOK。false や行が無ければ、無料枠が効いていない（1プロジェクトで無料なのは1つのデータベースだけ。作り直すと付かないことがある）と伝える
```
gcloud firestore databases describe --database="(default)"
```
3. 予約システムと設定ファイルがあるか確認。無ければ AI_SETUP.md の段階3をやり直す（このチェックはあなたが実行してよい）
```
cd ~/salon-booking-engine && ls my-salon.json && node scripts/check-config.cjs my-salon.json
```
`OK: 店名` とメニュー・7日分の営業時間が出たら、メニュー・料金・営業時間を店主に目で確認してもらう
4. 合言葉を作る：1-秘密の値のルールのコマンドを3回。1つ目 CANCEL_SECRET、2つ目 ADMIN_TOKEN、3つ目 SCHEDULER_TOKEN。安全な場所（パスワード管理アプリなど）にメモ。あわせて店主に ADMIN_PASSWORD（お店の画面の合言葉）を決めてもらう
5. 必要な機能をオンにする（1〜2分）
```
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com firestore.googleapis.com
```
6. サーバーにデータベースとビルドの許可を出す（飛ばすと公開で PERMISSION_DENIED。「要らない」と判断して飛ばさない）
```
PROJECT_ID=$(gcloud config get-value project)
PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')
gcloud projects add-iam-policy-binding $PROJECT_ID --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" --role="roles/datastore.user"
gcloud projects add-iam-policy-binding $PROJECT_ID --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" --role="roles/run.builder"
```
7. 公開する。CANCEL_SECRET・ADMIN_TOKEN・ADMIN_PASSWORD を聞かれた順に貼る。`SALON_CONFIG=../../my-salon.json` は**この形のまま**（my-salon.json だけにすると起動に失敗する）。「Do you want to continue (Y/n)?」は Y
```
read -s -p "CANCEL_SECRET（貼っても表示されません）: " CS; echo; read -s -p "ADMIN_TOKEN（貼っても表示されません）: " AT; echo; read -s -p "お店の画面の合言葉 ADMIN_PASSWORD（貼っても表示されません）: " AP; echo; cd ~/salon-booking-engine && gcloud run deploy salon-booking --source . --region asia-northeast1 --allow-unauthenticated --max-instances 1 --set-env-vars "SALON_CONFIG=../../my-salon.json,FIRESTORE_ROOT=salons/main,CANCEL_SECRET=$CS,ADMIN_TOKEN=$AT,ADMIN_PASSWORD=$AP"
```
最後に出る `Service URL: https://salon-booking-xxxxx.asia-northeast1.run.app` をメモしてもらう（以下「サーバーのURL」）
8. サーバーのURLを登録し、リマインドと自動再送の5分ごとのジョブ（Cloud Scheduler）を作る。SCHEDULER_TOKEN と、サーバーのURL（7で出たものをそのまま。最後の / は付けない）を聞かれた順に貼る
```
read -s -p "SCHEDULER_TOKEN（貼っても表示されません）: " ST; echo; read -p "サーバーのURL: " SU; SU=${SU%/}; gcloud run services update salon-booking --region asia-northeast1 --update-env-vars "PUBLIC_URL=$SU,SCHEDULER_TOKEN=$ST" && gcloud services enable cloudscheduler.googleapis.com && gcloud scheduler jobs create http salon-booking-cron --location asia-northeast1 --schedule "*/5 * * * *" --time-zone Asia/Tokyo --uri "$SU/api/cron/run-scheduled" --http-method POST --headers "Authorization=Bearer $ST"
```
- PUBLIC_URL は、お客様へのメールのキャンセルリンク・店主メールの「お店の画面で開く」リンク・お店の画面のログインに使う。**店主がお店の画面を開くURLと完全に同じ**にする（違うとログインできない）。あとで独自ドメインを付けたら、PUBLIC_URL もそれに変える
- このジョブが、承認制の自動確定・前日リマインド・失敗した通知の自動再送を5分ごとに動かす。無いとリマインドが届かない
- Cloud Scheduler は請求先アカウントごとに月3ジョブまで無料。この1つだけなら費用はかからない見込み
- 「already exists」と出たら、ジョブはもう作ってある。作り直すなら `gcloud scheduler jobs delete salon-booking-cron --location asia-northeast1` のあとにもう一度
- 動いたか確かめる：`gcloud scheduler jobs run salon-booking-cron --location asia-northeast1` のあと、ログに 401 が出ていなければOK

### 3-3. 動作確認（店主がスマホとPCで）
1. スマホでサーバーのURLを開く → 入口ページ（作らない設定なら予約ページ）
2. 自分の名前で来週に1件予約 → 完了画面の「キャンセルページ」からキャンセルできるか
3. PCとスマホで `サーバーのURL/admin.html` → ADMIN_PASSWORD（合言葉）でログイン → 週のカレンダーに今の予約が出るか。空き時間を押して、個人予定（休憩など）を1つ入れて消してみる
ここで WEB予約としては完成。LINE を使わないなら、このURLを Instagram やGoogleビジネスプロフィールに貼れば使える

### 3-4. Gmail をつなぐ（店主への通知メールと、お客様への確認メール・リマインド）
notify.owner が email（初期設定）か、notify.customer.email が true（初期設定）なら必ずやる。お客様へのメールも、店主の Gmail から送られる（お客様が返信すると店主の Gmail に届く）。Gmail の個人アカウントは1日500通まで
1. https://myaccount.google.com/security で「2段階認証プロセス」をオン（オフだとアプリパスワードが作れない）
2. https://myaccount.google.com/apppasswords でアプリ名「予約システム」→ 作成。16文字（4文字ずつ空白区切り）が出る。閉じると二度と見られないのですぐメモ。普段のGoogleのパスワードではない
3. 空白を消した16文字で入れる
```
read -p "Gmailのアドレス: " OE; read -s -p "アプリパスワード16文字（貼っても表示されません）: " GP; echo; gcloud run services update salon-booking --region asia-northeast1 --update-env-vars "OWNER_EMAIL=$OE,GMAIL_APP_PASSWORD=$GP"
```
4. 自分の別のメールアドレスで WEB予約を1件 → 店主の Gmail に「【新しい予約】」（「お店の画面で開く」リンク付き）、予約に入れたアドレスに「ご予約確定のお知らせ」（キャンセル用リンク付き）が届くか（迷惑メールも見る）。リンクが入っていなければ PUBLIC_URL が入っていない（3-2の8）。届かなければログの「店主への〜」の行を見る。「オフです」なら値が入っていない、「失敗しました」ならアドレスかアプリパスワードの間違い
通知は予約・日時の変更・キャンセルで届く。LINE の月200通の枠は使わない

### 3-5. 設定を変えたいとき
公開したあとは、たいていの設定は**お店の画面の「設定」**で変えられる。公開し直しはいらない。まずこちらを案内する
- 画面で変えられるもの：メニュー（追加・料金・時間・並び替え・非表示）、定休日・営業時間（適用開始日つき）、臨時休業・臨時営業、当日予約と締切、何日先まで、お客様のキャンセル期限、承認制、1日の予約上限、取消理由と文面、お知らせ（店主・お客様・リマインド）、AI受付のON/OFF、よくある質問（FAQ。AI受付が答える）
- 画面で一度メニューを保存したら、以後メニューは画面が正。設定ファイルでメニューの料金などを直しても効かない（設定ファイルに新しく足したメニューだけは追加される）
- 設定ファイルでしか変えられないもの：店名、クーポン、組み合わせのルール（rules）、ホームページの文章（site）、カルテのON/OFF、AIの種類。これはあなたが my-salon.json を直す → チェック → 3-2の7（公開）をもう一度。`--update-env-vars` で入れた値は残る

## 4. LINE につなぐ（画面操作は店主。値を入れるコマンドだけあなたが出す）

1. LINE公式アカウントを作る（無料のコミュニケーションプランでよい）。持っていれば飛ばす
2. Messaging API をオンにする：LINE Official Account Manager（https://manager.line.biz/ ）→ アカウント →「設定」→「Messaging API」→「Messaging APIを利用する」→ 新しいプロバイダーを作る（名前は店名）。**今の LINE Developers では Messaging API チャネルを直接作れない**。古い手順（Developers でチャネル新規作成）を案内しない
3. チャネルアクセストークン：LINE Developers（https://developers.line.biz/console/ ）→ そのプロバイダー → Messaging API のチャネル →「Messaging API設定」タブ一番下「チャネルアクセストークン（長期）」→ 発行。これが LINE_CHANNEL_ACCESS_TOKEN
4. LINEログインチャネル：**同じプロバイダー**で「新規チャネル作成」→「LINEログイン」、アプリタイプ「ウェブアプリ」。「チャネル基本設定」の**チャネルID**（数字）が LINE_LOGIN_CHANNEL_ID（Messaging API のチャネルIDではない）。同じタブの「リンクされたLINE公式アカウント」で 1 のアカウントを選んで保存。**これは必ずやる**。空のままだと、予約ページでお客様が友だち追加しているか確かめられず、「友だち追加してね」の案内も出ない（実際に出た詰まり）
5. LIFF：LINEログインチャネルの「LIFF」タブ →「追加」。名前「予約」、サイズ Full、エンドポイントURL `サーバーのURL/booking.html`、Scope は **openid と profile**（openid が無いと予約できない）、友だち追加オプション On（Normal）。出てくる LIFF ID（1234567890-AbCdEfGh の形）が LIFF_ID
6. LINEログインチャネルを「開発中」→「公開」にする（しないと店主以外が使えない）
7. チャネルシークレット：LINE Developers → **Messaging API** のチャネル →「チャネル基本設定」のチャネルシークレット（LINEログインチャネルのシークレットと間違えやすい。間違えると Webhook 検証で 401）。AI受付を使わなくても必要（お客様の友だち追加・ブロックを記録するため）
8. サーバーに入れる（LIFF ID とチャネルIDは表示される。トークンとシークレットは表示されない）
```
read -p "LIFF ID: " LI; read -p "LINEログインのチャネルID: " LC; read -s -p "チャネルアクセストークン（貼っても表示されません）: " TK; echo; read -s -p "チャネルシークレット（貼っても表示されません）: " CSE; echo; gcloud run services update salon-booking --region asia-northeast1 --update-env-vars "LIFF_ID=$LI,LINE_LOGIN_CHANNEL_ID=$LC,LINE_CHANNEL_ACCESS_TOKEN=$TK,LINE_CHANNEL_SECRET=$CSE"
```
9. Webhook（AI受付を使わなくても必ず）：Messaging API チャネル「Messaging API設定」→ Webhook URL に `サーバーのURL/api/line/webhook` →「更新」→「検証」で成功 →「Webhookの利用」オン。これで、お客様が友だち追加・ブロックしたことをサーバーが覚え、ブロックした人にはLINEの代わりにメールでお知らせする
10. 通知を LINE で受け取る設定（notify.owner が line）のときだけ：Messaging API チャネル「チャネル基本設定」一番下「あなたのユーザーID」（Uで始まる）を入れる。店主は自分のLINEで公式アカウントを友だち追加しておく。1件ごとに月200通の枠を1通使うと伝える
```
read -p "あなたのユーザーID（Uで始まる）: " OU; gcloud run services update salon-booking --region asia-northeast1 --update-env-vars "OWNER_LINE_USER_ID=$OU"
```

### 4-1. リッチメニュー（トーク画面下のボタン）
画像は用意してある。自分で作らせない。
- ふつうは2つ版 `richmenu-large-2buttons-色.png`（左「予約する」右「予約の確認」）。右のボタンで、お客様が自分の予約の確認・キャンセル（マイページ）をできる。予約するだけでいい店は1つ版 `richmenu-large-1button-色.png`
- 色は green・beige・gray。large を small にすると高さ半分（small も1つ版・2つ版あり）
- 保存：https://github.com/salon-booking-oss/salon-booking-engine/tree/main/assets/richmenu でファイルを開き、右上のダウンロード（↓）。または Cloud Shell で `cd ~/salon-booking-engine && git pull && cloudshell download assets/richmenu/ファイル名`
- 好きな色で作りたい人だけ：https://salon-booking-oss.github.io/salon-booking-engine/richmenu/ で色コード（site.themeColor）を入れて保存
- 設定：Official Account Manager →「トークルーム管理」→「リッチメニュー」→「作成」。表示期間は今日から10年後など。テンプレートは画像に合わせる（2つ版大＝大の左右2分割、1つ版大＝大の分割なし）。画像をアップロード
- アクション：A（左）＝ リンク `https://liff.line.me/LIFF_ID`。B（右、2つ版だけ）＝ リンク `https://liff.line.me/LIFF_ID/mypage.html`（マイページ。予約の確認・キャンセル・LINE連携の解除ができる）。メニューのデフォルト表示は「表示する」。保存
- AI受付を使う店で、右のボタンをトークでの確認にしたい場合だけ、B をテキスト `予約の確認`（この5文字ちょうど）にしてもよい。AI受付をオンにするまでは押しても何も返らない

### 4-2. LINE で動作確認
スマホのLINEで公式アカウント →「予約する」→ 初回「許可する」→ お名前にLINEの名前が入っていればOK → 予約 → お客様としての確定メッセージがLINEに、通知がGmail（またはLINE）に届けば完成

### 4-3. AI受付（導入のときはやらない。公開後に店主が「使いたい」と言ったときだけ）
使い始めるときは、下の表を見せてAIの種類を選んでもらい、my-salon.json の `features.aiReception` を true、`ai` を足して、3-2の7（公開）をやり直してから、下の1〜6を案内する。

| AIの種類 | 向いているお店 | 予約1件の会話 | 1か月の目安（お客様50人が全員LINEのAI受付で予約した場合） |
|---|---|---|---|
| Claude Haiku 5.5（おすすめ） | 安く済ませたい。予約の受付ならこれで十分 | 約0.4〜0.8円 | 約20〜40円 |
| Claude Sonnet 5.5 | 組み合わせの多いメニューなどで、より正確に受けたい | 約8〜16円 | 約400〜800円 |
| OpenAI GPT-5.6 Luna | 安くしたい。OpenAI（ChatGPTの会社）のAPIを使いたい。軽い受付向け | 約1〜2円 | 約50〜100円 |

金額は、Anthropic・OpenAIの2026年12月の料金表と1ドル＝150円で計算した目安です（実際に測った金額ではありません）。お客様1人が「空きを聞く → 名前と電話を伝える → はい」の3往復で予約する計算で、会話が長くなる分を見込んで計算値の2倍までを幅にしています。予約せずに質問だけするお客様がいれば、その分増えます。ChatGPT Plus や Claude Pro などの月額プランとは別の料金（APIの利用料）で、月額プランに入っていてもAI受付の分は別にかかることも伝える。迷っていたら Claude Haiku を勧める。

使う機能は設定の `features`（`homepage`／`aiReception`／`karte` を true か false）に、AIの種類は `ai` に入れる（Sonnet は `"model": "claude-sonnet-5-5"`、Haiku は `"model": "claude-haiku-5-5"`。GPT-5.6 Luna は `"provider": "openai", "model": "gpt-5.6-luna"`）。迷っていたらClaude Haikuを勧める。

1. APIキー：Claude なら https://console.anthropic.com/ でアカウント作成 →「Billing」で支払い方法 →「Limits」で**月の上限額を必ず設定**（例：1,000円相当）→「API Keys」→「Create Key」（sk-ant- で始まる。一度しか表示されない）。GPT-5.6 Luna なら https://platform.openai.com/api-keys で同様に作り、支払い方法と上限額を設定
2. 入れる（OpenAI なら ANTHROPIC_API_KEY を OPENAI_API_KEY に変えて出す。設定ファイルの ai.provider と会社を合わせる）。チャネルシークレットとWebhookは4の7〜9で済んでいる
```
read -s -p "APIキー（貼っても表示されません）: " S1; echo; gcloud run services update salon-booking --region asia-northeast1 --update-env-vars "ANTHROPIC_API_KEY=$S1"
```
3. お店の画面の「設定」で AI受付がオンになっているか確かめる。よく聞かれること（駐車場、支払い方法など）は「よくある質問（FAQ）」に登録しておくと、AIがそのとおりに答える
4. Official Account Manager →「設定」→「応答設定」で「応答メッセージ」オフ（オンだと二重に返事が届く）
5. 試す：自分のLINEで「来週の土曜日、カットできますか？」→ 空きが返る → 名前と電話番号 →「はい、お願いします」→「ご予約が確定しました」が1回届き、Gmail に通知が来れば完成
6. ボタンも試す：「予約の確認」「予約の変更」（新しい日時 →「はい、お願いします」）「予約のキャンセル」（「取り消す」）
- 止めたいときは、お店の画面の「設定」で AI受付をオフにする（Webhookはオフにしない。友だち追加の記録に使っている）
- 1人1日の回数上限は設定ファイルの ai に `"dailyLimitPerUser": 20` など
- AIの種類を急いで変えたいときは `ANTHROPIC_MODEL=claude-sonnet-5-5` のように環境変数で入れると設定ファイルより優先される

## 5. 店主に伝えておくこと（公開が終わったら短く）
- お店の画面は `サーバーのURL/admin.html`。スマホのホーム画面に追加すると便利。合言葉（ADMIN_PASSWORD）で入り、その端末は90日ログインしたまま。スマホを無くしたら「ログイン中の端末」から「ログアウトさせる」
- 週・日のカレンダーで予約を見る。空き時間を押すと、電話や店頭で受けた予約や、個人予定（休憩・用事）を登録できる。営業時間外や重なりは、警告を確認したうえで「強制保存」できる
- 予約を押すと、日時・メニューの変更、キャンセル（理由を選ぶと、お客様に届く文面が変わる）、承認（承認制のとき）ができる
- 「設定」でメニュー・営業時間・臨時休業・受付ルール・お知らせ・FAQなどを変えられる（3-5）
- カルテ（使う設定なら）：お客様ごとの予約履歴と、来店ごとの施術記録。同じ人らしいカルテが2つあると「統合候補」が出るので、確かめてから統合する
- お客様から「データを消して」と頼まれたら、「お客様データの削除」で、電話番号・メール・名前で探して個人情報をまとめて削除できる（予約の日時・料金は帳簿として残る）
- 月に1回くらい、「設定」の「バックアップをダウンロード」でパソコンに保存しておく
- お客様に届かなかったお知らせは自動で再送され、それでもダメなものは「未解決の通知」に出る。確認して「確認済み」にする
- いたずら予約の防止：1日に同じ電話番号から3件、同じメールから3件、お店全体で30件まで。超えた分は「承認待ち」になり、店主が承認かお断りを選ぶ（上限の2倍を超えるとお断り）。上限は「設定」で変えられる
- LINE 無料プランは、お店から送るメッセージが月200通まで。数えるのは、LINEのお客様への確定・変更・キャンセル連絡と前日リマインド、通知をLINEで受け取る場合の通知。AI受付の返事と、メール通知は数えない。お客様がブロックしていたら、LINEではなくメールで送る（メールが無ければ「未解決の通知」に出る）
- 本番で使う前に、自分で予約・キャンセルを何回か試す

## 6. 写真付きのカルテが欲しいと言われたら
内蔵カルテ（features.karte）とは別に、Baserow（https://baserow.io 、Free は3,000行・2GBまで）で「お客様」「来店記録」の2つの表を作る方法がある。予約システムとは自動でつながらない（手で入力）。作り方：Baserow に「カルテ」データベースを作り、表を2つ。①お客様（名前、ふりがな、電話番号、誕生日、アレルギー・注意、髪質、好み・NG、来店記録＝来店記録の表へのリンク、来店回数＝Count、最終来店日＝来店日のRollup max）②来店記録（来店日、お客様＝お客様の表へのリンク、メニュー、薬剤・レシピ、施術メモ、写真＝File、料金、次回の提案）。Freeプランは3,000行を超えると行が足せなくなる。写真は顔が写る個人情報なので、お客様に一言断ってから。月1回 CSV に書き出して保存。1手ずつ画面に合わせて案内する

## 7. 詰まりと直し方（実際に出たもの）

- **プロジェクトが作れない（上限）**：請求先にぶら下がるプロジェクト数の上限。使っていないプロジェクトの課金を外すかシャットダウン。**今お店で動いているプロジェクトは絶対に触らせない**
- **「お支払い」が無い**：今は「課金」という名前
- **Firestore で Enterprise が選ばれている／「限定的」と「開く」で迷う**：Standard Edition、限定的
- **`The required property [project] is not currently set`**：3-2の1をやってから公開をやり直す
- **`PERMISSION_DENIED: Build failed because the default service account is missing required IAM permissions`**：3-2の5と6を全部やってから公開をやり直す
- **`container failed to start and listen on the port`**：ログを見る。`ENOENT … /workspace/examples/line-booking/my-salon.json` なら SALON_CONFIG の書き方の間違い。`../../my-salon.json` のまま公開をやり直す。my-salon.json が ~/salon-booking-engine に無ければ置き直す
- **AIの案内した LINE の画面が無い**：Messaging API は Official Account Manager からオンにする（4の2）
- **CANCEL_SECRET を自分で決めてと言われた**：1のコマンドで作る
- **.env や nano に入ってしまった**：Ctrl+X → N で抜ける。秘密の値は read -s の1行で
- **Webhook 検証で 401 Unauthorized**：LINE_CHANNEL_SECRET が Messaging API のものではない（LINEログインチャネルのものを入れた）。入れ直して1〜2分後にもう一度検証
```
read -s -p "チャネルシークレット（貼っても表示されません）: " S1; echo; gcloud run services update salon-booking --region asia-northeast1 --update-env-vars "LINE_CHANNEL_SECRET=$S1"
```
- **LINE で「ただいま自動受付が混み合っています」**：AIの会社への問い合わせが失敗している。ログを見て次のどれか
  - 設定ファイルの ai.provider と入れたキーの会社が違う（anthropic ↔ ANTHROPIC_API_KEY、openai ↔ OPENAI_API_KEY）。前のAIの provider が残っていることが多い。直したら公開をやり直す（設定ファイルは公開時に焼き込まれる）
  - `Cannot convert argument to a ByteString … 65288`：キーに全角文字（65288 は全角の「（」）が混ざっている。管理画面のコピーボタンで sk- から始まるキーだけをコピーして入れ直す
  - `401 Incorrect API key provided: sk-sk-…`：sk- が二重。入れ直す
  - 支払い方法が未登録、上限額に達している
- **長いコマンドで `No configuration change requested` や `--update-env-vars=…: command not found`**：折り返しの改行が混ざった。AI_SETUP.md の「コマンドファイル」の形で渡し直す
- **お店の画面に合言葉でログインできない**：PUBLIC_URL と、開いているURLが違う（https:// から最後まで同じか。独自ドメインやもう1つの run.app のURLで開いていないか）。合言葉は8文字以上か（短いとログに「ADMIN_PASSWORD が短すぎます」）。5回続けて間違えたらロックが解けるまで待つ（15分から、繰り返すと長くなる）。どうしても入れなければ ADMIN_TOKEN で入れる
- **メールにキャンセルリンクや「お店の画面で開く」リンクが無い**：PUBLIC_URL が入っていない（ログに「PUBLIC_URL が設定されていないため」）。3-2の8をやる
- **前日リマインドが届かない**：Cloud Scheduler のジョブがあるか（`gcloud scheduler jobs list --location asia-northeast1`）。ログに /api/cron/run-scheduled の 401 があれば、ジョブの SCHEDULER_TOKEN とサーバーの SCHEDULER_TOKEN が違う（32文字以上か）。設定の notify.reminder.enabled が true か。WEBのお客様はメールアドレスを入れていて、Gmail がつながっているか
- **WEB予約でメールアドレスが必須になった**：notify.customer.email が true で Gmail がつながっていると、確認メールを送るために必須になる。メールを送らないなら notify.customer.email を false にして公開し直す
- **お客様が「本日のWEBでのご予約の受付上限に達しました」と言われる**：いたずら防止の1日の上限（booking.dailyLimits）。家族の分をまとめて入れる店なら perPhone を増やす
- **予約ページに「友だち追加」の案内が出ない／お客様が友だち追加しているのにLINEのお知らせがメールになる**：LINEログインチャネルの「リンクされたLINE公式アカウント」が空（4の4）。Webhookがオフか検証が失敗している（4の9）
- **画面でメニューを直したのに、設定ファイルを直して公開し直したら変わらない／その逆**：画面で一度メニューを保存すると、画面が正（3-5）
- **予約画面で「このクーポンは現在ご利用いただけません」**：その日がクーポンの期間（validFrom・validUntil）や曜日（weekdays）の外。正常な動き。条件を変えるなら設定ファイルの coupons を直して公開し直す
- **設定チェックで coupons のエラー**：中身に料金の幅（priceMaxYen）があるのに priceYen を使っている → discountYen にする。menuIds に無いメニューid → メニューの id に合わせる
- **予約ページが internal_error**：ログを見る。3-2の6の許可忘れが多い
- **LINE で予約しようとすると止まる**：LIFF の Scope に openid があるか、LINE_LOGIN_CHANNEL_ID が LINEログインチャネルのIDか
- **お客様に LINE が届かない**：お客様が友だち追加しているか、LIFF の友だち追加オプションが On か、Messaging API と LINEログインが同じプロバイダーか
- **店主以外が LINE で開けない**：LINEログインチャネルを「公開」にしたか
- **キャンセルリンクが使えなくなった**：CANCEL_SECRET を変えた
- **AI受付が返事をしない**：Webhook 検証が成功するか、「Webhookの利用」がオンか、features.aiReception が true か。ログに「AI受付はオフのままです」と出ていれば、そこに書かれた値が入っていない
- **ホームページが出ない**：features.homepage が true か。設定を直したら公開をやり直す
- **秘密の値をAIタブに貼ってしまった**：作り直して read -s の1行で入れ直す（1を参照）
- 直したあとは1〜2分待って、ログに新しいエラーが無いか見てから試し直す
