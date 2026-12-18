#!/usr/bin/env bash
# one-op-plus（salon-booking-engine）LINE 連携ガイド＆設定スクリプト
# LINE の管理画面操作を1手ずつ案内し、必要な値を予約システムへ反映します。
# 途中でやめても、もう一度実行すれば途中から再開できます。

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGION="asia-northeast1"
SERVICE_NAME="salon-booking"
STATE_DIR="${ONE_OP_PLUS_STATE_DIR:-${HOME}/.one-op-plus}"
STATE_FILE="${STATE_DIR}/state"
TOTAL_STEPS=11

step_banner() {
  local num="$1"
  local msg="$2"
  echo ""
  echo "------------------------------------------------------------"
  echo "[${num}/${TOTAL_STEPS}] ${msg}"
  echo "------------------------------------------------------------"
}

fail_exit() {
  local what="$1"
  local how="$2"
  echo ""
  echo "============================================================"
  echo "エラーで止まりました"
  echo "------------------------------------------------------------"
  echo "何が起きたか: ${what}"
  if [ -n "${how}" ]; then
    echo "どうすればよいか:"
    printf '%s\n' "${how}"
  fi
  echo ""
  echo "解決したあと、もう一度 bash ~/salon-booking-engine/install-line.sh を実行すれば続きから始められます。"
  echo "============================================================"
  exit 1
}

state_get() {
  local key="$1"
  if [ ! -f "${STATE_FILE}" ]; then
    return 0
  fi
  local line val=""
  while IFS= read -r line || [ -n "${line}" ]; do
    case "${line}" in
      "${key}="*) val="${line#*=}" ;;
    esac
  done < "${STATE_FILE}"
  printf '%s' "${val}"
}

state_set() {
  local key="$1"
  local val="$2"
  mkdir -p "${STATE_DIR}" || return 1
  local tmp="${STATE_FILE}.tmp.$$"
  : > "${tmp}"
  if [ -f "${STATE_FILE}" ]; then
    local line
    while IFS= read -r line || [ -n "${line}" ]; do
      case "${line}" in
        "${key}="*) ;;
        *) printf '%s\n' "${line}" >> "${tmp}" ;;
      esac
    done < "${STATE_FILE}"
  fi
  printf '%s=%s\n' "${key}" "${val}" >> "${tmp}"
  chmod 600 "${tmp}" 2>/dev/null || true
  mv "${tmp}" "${STATE_FILE}"
}

read_line() {
  local _rl_prompt="$1"
  local _rl_var="$2"
  local _rl_input=""
  printf '%s' "${_rl_prompt}"
  if ! IFS= read -r _rl_input; then
    echo ""
    fail_exit "入力が途中で終了しました。" "もう一度コマンドを実行すれば、途中の番号から再開できます。"
  fi
  if [ ! -t 0 ]; then
    echo ""
  fi
  _rl_input="${_rl_input%$'\r'}"
  printf -v "${_rl_var}" '%s' "${_rl_input}"
}

read_secret() {
  local _rs_prompt="$1"
  local _rs_var="$2"
  local _rs_input=""
  printf '%s' "${_rs_prompt}"
  if ! IFS= read -r -s _rs_input; then
    echo ""
    fail_exit "入力が途中で終了しました。" "もう一度コマンドを実行すれば、途中の番号から再開できます。"
  fi
  echo ""
  _rs_input="${_rs_input%$'\r'}"
  printf -v "${_rs_var}" '%s' "${_rs_input}"
}

wait_enter() {
  local dummy=""
  read_line "終わったら Enter を押して次へ進んでください: " dummy
}

# examples/line-booking/env-check.cjs を使って前後の空白・カッコを外し、形を確認する
# 秘密の値は標準入力で渡し、コマンド引数やログには出さない
clean_and_check_token() {
  local _cct_key="$1"
  local _cct_raw="$2"
  local _cct_out_var="$3"
  local _cct_err_file
  _cct_err_file="$(mktemp "${TMPDIR:-/tmp}/oneop-check.XXXXXX")"
  local _cct_cleaned=""
  _cct_cleaned="$(printf '%s' "${_cct_raw}" | LINE_CHECK_KEY="${_cct_key}" node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { checkEnv } = require(path.join(process.argv[1], "examples/line-booking/env-check.cjs"));
    const key = process.env.LINE_CHECK_KEY;
    const raw = fs.readFileSync(0, "utf8").replace(/\r$/, "");
    const { env, notices, warnings } = checkEnv({ [key]: raw });
    for (const n of notices) process.stderr.write("NOTICE:" + n + "\n");
    for (const w of warnings) process.stderr.write("WARN:" + w + "\n");
    process.stdout.write(env[key] || "");
  ' "${REPO_DIR}" 2>"${_cct_err_file}")"

  local _cct_has_warn="false"
  local _cct_line=""
  while IFS= read -r _cct_line; do
    case "${_cct_line}" in
      NOTICE:*) echo "※ ${_cct_line#NOTICE:}" ;;
      WARN:*)
        echo "× ${_cct_line#WARN:}"
        _cct_has_warn="true"
        ;;
    esac
  done < "${_cct_err_file}"
  rm -f "${_cct_err_file}"

  if [ -z "${_cct_cleaned}" ]; then
    echo "× 値が空です。コピーした値をそのまま貼り付けてください。"
    return 1
  fi
  case "${_cct_cleaned}" in
    *,*)
      echo "× 値にカンマ（,）が含まれています。コピーし直してください。"
      return 1
      ;;
  esac
  if [ "${_cct_has_warn}" = "true" ]; then
    return 1
  fi
  printf -v "${_cct_out_var}" '%s' "${_cct_cleaned}"
  return 0
}

prompt_channel_secret() {
  local _pcs_out_var="$1"
  echo "※ 貼っても打っても画面には何も表示されません。それで正常です。"
  local _pcs_raw="" _pcs_val=""
  while true; do
    read_secret "Messaging API チャネルの「チャネルシークレット」: " _pcs_raw
    if clean_and_check_token "LINE_CHANNEL_SECRET" "${_pcs_raw}" _pcs_val; then
      printf -v "${_pcs_out_var}" '%s' "${_pcs_val}"
      return 0
    fi
  done
}

echo "============================================================"
echo "  one-op-plus LINE 予約連携ガイド"
echo "============================================================"

if ! command -v gcloud >/dev/null 2>&1; then
  fail_exit \
    "gcloud コマンドが見つかりませんでした。" \
    "Cloud Shell（https://shell.cloud.google.com/）で実行してください。"
fi

if ! command -v node >/dev/null 2>&1; then
  fail_exit \
    "node コマンドが見つかりませんでした。" \
    "Cloud Shell（https://shell.cloud.google.com/）で実行してください。"
fi

ACTIVE_ACCOUNT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n 1)"
if [ -z "${ACTIVE_ACCOUNT}" ]; then
  fail_exit \
    "Google Cloud にログインしているアカウントが見つかりませんでした。" \
    "Cloud Shell（https://shell.cloud.google.com/）で実行してください。"
fi

PROJECT_ID="$(state_get "PROJECT_ID")"
if [ -z "${PROJECT_ID}" ]; then
  CURRENT_PROJ="$(gcloud config get-value project 2>/dev/null || true)"
  if [ -n "${CURRENT_PROJ}" ] && [ "${CURRENT_PROJ}" != "(unset)" ]; then
    PROJECT_ID="${CURRENT_PROJ}"
  fi
fi
if [ -z "${PROJECT_ID}" ]; then
  read_line "設定する Google Cloud のプロジェクトIDを入力してください: " PROJECT_ID
  PROJECT_ID="${PROJECT_ID#"${PROJECT_ID%%[![:space:]]*}"}"
  PROJECT_ID="${PROJECT_ID%"${PROJECT_ID##*[![:space:]]}"}"
  if [ -z "${PROJECT_ID}" ]; then
    fail_exit "プロジェクトIDが空です。" "先に install.sh を実行してから LINE 連携を行ってください。"
  fi
  state_set "PROJECT_ID" "${PROJECT_ID}"
fi

if ! SET_OUT="$(gcloud config set project "${PROJECT_ID}" 2>&1)"; then
  echo "${SET_OUT}"
  fail_exit "プロジェクト（${PROJECT_ID}）の切り替えに失敗しました。" "プロジェクトIDを確認してください。"
fi

SERVICE_URL="$(state_get "SERVICE_URL")"
if [ -z "${SERVICE_URL}" ]; then
  SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --region "${REGION}" --format='value(status.url)' 2>/dev/null)"
  if [ -n "${SERVICE_URL}" ]; then
    state_set "SERVICE_URL" "${SERVICE_URL}"
  fi
fi
if [ -z "${SERVICE_URL}" ]; then
  fail_exit \
    "公開済みの予約システムの URL が見つかりませんでした。" \
    "先に bash ~/salon-booking-engine/install.sh を完了させてください。"
fi
SERVICE_URL="${SERVICE_URL%/}"

echo "対象プロジェクト: ${PROJECT_ID}"
echo "予約システムURL : ${SERVICE_URL}"

# 途中再開の番号を聞く
LAST_LINE_STEP="$(state_get "LINE_LAST_STEP")"
START_STEP=1
if [ -n "${LAST_LINE_STEP}" ] && [[ "${LAST_LINE_STEP}" =~ ^[0-9]+$ ]]; then
  NEXT_SUGGEST=$((LAST_LINE_STEP + 1))
  if [ "${NEXT_SUGGEST}" -gt "${TOTAL_STEPS}" ]; then
    NEXT_SUGGEST=1
  fi
  echo ""
  echo "前回は手順 ${LAST_LINE_STEP} まで終わっています。"
  while true; do
    ans_step=""
    read_line "どこから始めますか？（1〜11）[Enter で ${NEXT_SUGGEST}]: " ans_step
    [ -z "${ans_step}" ] && ans_step="${NEXT_SUGGEST}"
    if [[ "${ans_step}" =~ ^[0-9]+$ ]] && [ "${ans_step}" -ge 1 ] && [ "${ans_step}" -le "${TOTAL_STEPS}" ]; then
      START_STEP="${ans_step}"
      break
    fi
    echo "1〜11 の数字で入力してください。"
  done
fi

LIFF_ID="$(state_get "LIFF_ID")"

# ------------------------------------------------------------------
# 手順 1
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 1 ]; then
  step_banner 1 "LINE公式アカウントを作る"
  echo "お店の LINE公式アカウント を作ります（無料の「コミュニケーションプラン」で大丈夫です）。"
  echo "すでに LINE公式アカウント を持っている場合は、そのまま次へ進んでください。"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "1"
fi

# ------------------------------------------------------------------
# 手順 2
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 2 ]; then
  step_banner 2 "Messaging API を有効にする"
  echo "ブラウザで LINE Official Account Manager を開きます："
  echo ""
  echo "https://manager.line.biz/"
  echo ""
  echo "手順："
  echo "  1. お店のアカウントを選ぶ"
  echo "  2. 右上の「設定」→ 左メニューの「Messaging API」を開く"
  echo "  3. 「Messaging APIを利用する」を押す"
  echo "  4. 新しいプロバイダーを作る（名前はお店の名前にしてください）"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "2"
fi

# ------------------------------------------------------------------
# 手順 3
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 3 ]; then
  step_banner 3 "チャネルアクセストークン（長期）を発行する"
  echo "ブラウザで LINE Developers コンソールを開きます："
  echo ""
  echo "https://developers.line.biz/console/"
  echo ""
  echo "手順："
  echo "  1. 手順2で作ったプロバイダーを開く"
  echo "  2. Messaging API のチャネルを開く"
  echo "  3. 「Messaging API設定」タブの一番下にある「チャネルアクセストークン（長期）」の「発行」を押す"
  echo "  4. 出た長い文字列を、あとで貼り付けられるようにそのまま開いておく（または控える）"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "3"
fi

# ------------------------------------------------------------------
# 手順 4
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 4 ]; then
  step_banner 4 "LINEログインチャネルを作る"
  echo "手順3と同じプロバイダー画面で、次の操作をします："
  echo "  1. 「新規チャネル作成」→「LINEログイン」を選ぶ"
  echo "  2. アプリタイプは「ウェブアプリ」を選ぶ"
  echo "  3. できたら「チャネル基本設定」タブの「チャネルID」（数字）を控える"
  echo "  4. 同じタブの「リンクされたLINE公式アカウント」で、手順1のお店のアカウントを選んで保存する"
  echo "     ※ 必ず保存してください。空のままだと友だち確認が動きません。"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "4"
fi

# ------------------------------------------------------------------
# 手順 5
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 5 ]; then
  step_banner 5 "LIFF（予約画面の入口）を追加する"
  echo "手順4で作った LINEログインチャネル の「LIFF」タブを開き、「追加」を押します。"
  echo ""
  echo "次のように入力してください："
  echo "  ・LIFFアプリ名　　　　: 予約"
  echo "  ・サイズ　　　　　　　: Full"
  echo "  ・エンドポイントURL　 : 下のURLをそのままコピーして貼る"
  echo ""
  echo "${SERVICE_URL}/booking.html"
  echo ""
  echo "  ・Scope　　　　　　　 : openid と profile にチェック"
  echo "  ・友だち追加オプション: On（Normal）"
  echo ""
  echo "追加できたら、一覧に出た「LIFF ID」（数字-英数字 の形）を控えてください。"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "5"
fi

# ------------------------------------------------------------------
# 手順 6
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 6 ]; then
  step_banner 6 "LINEログインチャネルを公開する"
  echo "手順4で作った LINEログインチャネル の画面上部にある「開発中」を押し、「公開」に切り替えてください。"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "6"
fi

# ------------------------------------------------------------------
# 手順 7
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 7 ]; then
  step_banner 7 "Messaging API チャネルのシークレットを控える"
  echo "同じプロバイダーの「Messaging API」チャネルを開いてください。"
  echo "（※ LINEログインチャネルのほうではありません）"
  echo ""
  echo "「チャネル基本設定」タブにある「チャネルシークレット」を控えてください。"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "7"
fi

# ------------------------------------------------------------------
# 手順 8
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 8 ]; then
  step_banner 8 "控えた4つの値を予約システムに入れる"
  echo "手順3〜7で控えた値を順番に入力してください（前後の空白やカッコは自動で外します）。"
  echo ""

  LINE_LOGIN_CHANNEL_ID=""
  LINE_CHANNEL_ACCESS_TOKEN=""
  LINE_CHANNEL_SECRET=""

  while true; do
    raw_liff=""
    read_line "1) LIFF ID（例: 2000000000-AbCdEfGh）: " raw_liff
    if clean_and_check_token "LIFF_ID" "${raw_liff}" LIFF_ID; then
      break
    fi
  done

  while true; do
    raw_cid=""
    read_line "2) LINEログインのチャネルID（数字）: " raw_cid
    if clean_and_check_token "LINE_LOGIN_CHANNEL_ID" "${raw_cid}" LINE_LOGIN_CHANNEL_ID; then
      break
    fi
  done

  echo ""
  echo "※ 次の2つは貼っても打っても画面には何も表示されません。それで正常です。"
  while true; do
    raw_tok=""
    read_secret "3) Messaging API のチャネルアクセストークン（長期）: " raw_tok
    if clean_and_check_token "LINE_CHANNEL_ACCESS_TOKEN" "${raw_tok}" LINE_CHANNEL_ACCESS_TOKEN; then
      break
    fi
  done

  while true; do
    raw_sec=""
    read_secret "4) Messaging API のチャネルシークレット: " raw_sec
    if clean_and_check_token "LINE_CHANNEL_SECRET" "${raw_sec}" LINE_CHANNEL_SECRET; then
      break
    fi
  done

  echo ""
  echo "予約システムに LINE の設定を反映しています…"
  gcloud run services update "${SERVICE_NAME}" \
    --region "${REGION}" \
    --quiet \
    --update-env-vars "LIFF_ID=${LIFF_ID},LINE_LOGIN_CHANNEL_ID=${LINE_LOGIN_CHANNEL_ID},LINE_CHANNEL_ACCESS_TOKEN=${LINE_CHANNEL_ACCESS_TOKEN},LINE_CHANNEL_SECRET=${LINE_CHANNEL_SECRET}"
  UPDATE_RC=$?
  unset LINE_CHANNEL_ACCESS_TOKEN LINE_CHANNEL_SECRET
  if [ "${UPDATE_RC}" -ne 0 ]; then
    fail_exit \
      "LINE の設定の反映に失敗しました。" \
      "少し待ってからもう一度実行し、手順8からやり直してください。"
  fi
  state_set "LIFF_ID" "${LIFF_ID}"
  echo "LINE の設定を反映しました。"
  state_set "LINE_LAST_STEP" "8"
fi

# ------------------------------------------------------------------
# 手順 9
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 9 ]; then
  step_banner 9 "Webhook URL を設定して検証する"
  while true; do
    echo "Messaging API チャネルの「Messaging API設定」タブを開き、次を行ってください："
    echo "  1. Webhook URL に下のURLを貼って「更新」を押す"
    echo ""
    echo "${SERVICE_URL}/api/line/webhook"
    echo ""
    echo "  2. 「検証」ボタンを押して「成功」と出るのを確認する"
    echo "  3. 「Webhookの利用」をオンにする"
    echo ""
    verify_ans=""
    read_line "「検証」は成功しましたか？（Y/n）: " verify_ans
    case "${verify_ans}" in
      n|N|no|NO)
        echo ""
        echo "検証で 401 などのエラーが出る場合は、手順7の「チャネルシークレット」の間違いです。"
        echo "（LINEログインではなく、Messaging API チャネルの『チャネル基本設定』にあるチャネルシークレットです）"
        retry_sec=""
        read_line "チャネルシークレットだけ入れ直しますか？（Y/n）: " retry_sec
        case "${retry_sec}" in
          n|N|no|NO)
            echo "確認できたら、もう一度「検証」を試してください。"
            ;;
          *)
            NEW_LINE_SECRET=""
            prompt_channel_secret NEW_LINE_SECRET
            echo "チャネルシークレットを更新しています…"
            gcloud run services update "${SERVICE_NAME}" \
              --region "${REGION}" \
              --quiet \
              --update-env-vars "LINE_CHANNEL_SECRET=${NEW_LINE_SECRET}"
            SEC_RC=$?
            unset NEW_LINE_SECRET
            if [ "${SEC_RC}" -ne 0 ]; then
              fail_exit \
                "チャネルシークレットの更新に失敗しました。" \
                "少し待ってからもう一度実行し、手順9からやり直してください。"
            fi
            echo "更新しました。LINE Developers の画面でもう一度「検証」を押してください。"
            echo ""
            ;;
        esac
        ;;
      *)
        break
        ;;
    esac
  done
  state_set "LINE_LAST_STEP" "9"
fi

# ------------------------------------------------------------------
# 手順 10
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 10 ]; then
  step_banner 10 "リッチメニュー（トーク画面下のボタン）を設定する"

  if [ -z "${LIFF_ID}" ]; then
    echo "リッチメニューのリンクを作るため、手順5で控えた LIFF ID を教えてください。"
    while true; do
      raw_liff=""
      read_line "LIFF ID（例: 2000000000-AbCdEfGh）: " raw_liff
      if clean_and_check_token "LIFF_ID" "${raw_liff}" LIFF_ID; then
        state_set "LIFF_ID" "${LIFF_ID}"
        break
      fi
    done
    echo ""
  fi

  echo "1. まずメニュー用の画像をパソコンにダウンロードします。"
  echo "   画像は assets/richmenu/ に用意しています（ふつうは richmenu-large-2buttons-色.png）。"
  echo "   Cloud Shell の別タブなどで、次のコマンドを実行するとダウンロードできます："
  echo ""
  echo "cloudshell download ~/salon-booking-engine/assets/richmenu/richmenu-large-2buttons-beige.png"
  echo ""
  echo "   ※ 他の色もあります："
  echo "     - グレー　: richmenu-large-2buttons-gray.png"
  echo "     - グリーン: richmenu-large-2buttons-green.png"
  echo ""
  echo "2. LINE Official Account Manager を開きます："
  echo ""
  echo "https://manager.line.biz/"
  echo ""
  echo "3. 左メニュー「トークルーム管理」→「リッチメニュー」→「作成」を押します。"
  echo "4. 2分割のテンプレートを選び、ダウンロードした画像をアップロードします。"
  echo "5. アクションのタイプをどちらも「リンク」にして、下のURLをそのまま貼ります："
  echo ""
  echo "   A（左・予約する）のリンク："
  echo "https://liff.line.me/${LIFF_ID}"
  echo ""
  echo "   B（右・予約の確認）のリンク："
  echo "https://liff.line.me/${LIFF_ID}/mypage.html"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "10"
fi

# ------------------------------------------------------------------
# 手順 11
# ------------------------------------------------------------------
if [ "${START_STEP}" -le 11 ]; then
  step_banner 11 "スマホの LINE で試す"
  echo "スマホの LINE でお店の公式アカウントを開いて、次の流れを試してください："
  echo "  1. 下のリッチメニューの「予約する」をタップ"
  echo "  2. 初回だけ出る「許可する」をタップ"
  echo "  3. テストで1件予約を入れて、LINEに予約確認が届くか確認"
  echo ""
  wait_enter
  state_set "LINE_LAST_STEP" "11"
fi

echo ""
echo "============================================================"
echo "  LINE 予約の設定が完了しました！"
echo "============================================================"
