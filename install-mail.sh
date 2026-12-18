#!/usr/bin/env bash
# one-op-plus（salon-booking-engine）Gmail お知らせ設定スクリプト
# あとから Gmail の予約お知らせを追加・変更するときに実行します。
# my-salon.json は書き換えません（店舗画面の「設定」で切り替えられます）。

REGION="asia-northeast1"
SERVICE_NAME="salon-booking"
STATE_DIR="${ONE_OP_PLUS_STATE_DIR:-${HOME}/.one-op-plus}"
STATE_FILE="${STATE_DIR}/state"
TOTAL_STEPS=3

step_banner() {
  local num="$1"
  local msg="$2"
  echo ""
  echo "[${num}/${TOTAL_STEPS}] ${msg}"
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
  echo "解決したあと、もう一度 bash ~/salon-booking-engine/install-mail.sh を実行してください。"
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
    fail_exit "入力が途中で終了しました。" "もう一度コマンドを実行してください。"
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
    fail_exit "入力が途中で終了しました。" "もう一度コマンドを実行してください。"
  fi
  echo ""
  _rs_input="${_rs_input%$'\r'}"
  printf -v "${_rs_var}" '%s' "${_rs_input}"
}

echo "============================================================"
echo "  one-op-plus Gmail お知らせ設定"
echo "============================================================"

# [1/3] 環境とプロジェクトの確認
step_banner 1 "プロジェクトを確認しています…"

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
    fail_exit "プロジェクトIDが空です。" "先に install.sh を実行するか、正しいプロジェクトIDを入力してください。"
  fi
  state_set "PROJECT_ID" "${PROJECT_ID}"
fi

if ! SET_OUT="$(gcloud config set project "${PROJECT_ID}" 2>&1)"; then
  echo "${SET_OUT}"
  fail_exit \
    "プロジェクト（${PROJECT_ID}）の切り替えに失敗しました。" \
    "プロジェクトIDが正しいか確認してください。"
fi
echo "対象プロジェクト: ${PROJECT_ID}"

# [2/3] Gmail 情報の入力
step_banner 2 "Gmail の情報を入力してください"

echo ""
echo "Gmail のアプリパスワードの作り方："
echo "  1. Googleアカウントで2段階認証をオンにしてから https://myaccount.google.com/apppasswords を開く"
echo "  2. アプリ名に「予約システム」と入力して「作成」を押す"
echo "  3. 画面に出た16文字のアプリパスワードをコピーする（※普段のGmailのパスワードではありません）"
echo ""

OWNER_EMAIL=""
while true; do
  raw_mail=""
  read_line "お知らせを受け取る Gmail アドレス: " raw_mail
  OWNER_EMAIL="$(printf '%s' "${raw_mail}" | node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8").trim().replace(/^[（）()「」『』【】\[\]〔〕<>＜＞〈〉《》"'\''“”‘’]+|[（）()「」『』【】\[\]〔〕<>＜＞〈〉《》"'\''“”‘’]+$/g, "").trim();
    process.stdout.write(raw);
  ')"
  if [ -z "${OWNER_EMAIL}" ] || [[ "${OWNER_EMAIL}" != *@*.* ]] || [[ "${OWNER_EMAIL}" == *[[:space:]]* ]] || [[ "${OWNER_EMAIL}" == *,* ]]; then
    echo "メールアドレスの形がおかしいようです（例: example@gmail.com）。もう一度入力してください。"
    continue
  fi
  break
done

echo "※ 貼っても打っても画面には何も表示されません。それで正常です。"
GMAIL_APP_PASSWORD=""
while true; do
  raw_pw=""
  read_secret "16文字のアプリパスワード: " raw_pw
  GMAIL_APP_PASSWORD="$(printf '%s' "${raw_pw}" | node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8").replace(/[\s\u3000]+/g, "").replace(/^[（）()「」『』【】\[\]〔〕<>＜＞〈〉《》"'\''“”‘’]+|[（）()「」『』【】\[\]〔〕<>＜＞〈〉《》"'\''“”‘’]+$/g, "");
    process.stdout.write(raw);
  ')"
  if ! [[ "${GMAIL_APP_PASSWORD}" =~ ^[A-Za-z]{16}$ ]]; then
    echo "アプリパスワードは英字16文字のはずです（途中の空白は自動で消します）。普段のパスワードではなく、アプリパスワードを入れ直してください。"
    continue
  fi
  break
done

# [3/3] Cloud Run に反映（--update-env-vars のみ使用。--set-env-vars は使わない）
step_banner 3 "予約システムに Gmail 設定を反映しています…"

gcloud run services update "${SERVICE_NAME}" \
  --region "${REGION}" \
  --quiet \
  --update-env-vars "OWNER_EMAIL=${OWNER_EMAIL},GMAIL_APP_PASSWORD=${GMAIL_APP_PASSWORD}"
UPDATE_RC=$?
unset GMAIL_APP_PASSWORD
if [ "${UPDATE_RC}" -ne 0 ]; then
  fail_exit \
    "Gmail 設定の反映に失敗しました。" \
    "予約システム（salon-booking）が公開済みか確認してから、もう一度実行してください。"
fi

SERVICE_URL="$(state_get "SERVICE_URL")"
echo ""
echo "============================================================"
echo "  Gmail の設定を反映しました"
echo "============================================================"
echo ""
echo "最後に、店舗画面の『設定』→お知らせで、"
echo "  ・お店へのお知らせを「メール」に"
echo "  ・お客様へのメールを「オン」に"
echo "切り替えて保存してください。"
if [ -n "${SERVICE_URL}" ]; then
  echo ""
  echo "店舗画面: ${SERVICE_URL}/admin.html"
fi
echo "============================================================"
