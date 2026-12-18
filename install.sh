#!/usr/bin/env bash
# one-op-plus（salon-booking-engine）インストーラー
# Cloud Shell で実行すると、予約システムの入口ページ・予約ページ・店舗画面を公開します。
# 途中で止まっても、同じコマンドをもう一度実行すれば続きから進みます。

# set -e は使わず、失敗時は必ず日本語で原因と対処法を出してから止める。

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGION="asia-northeast1"
SERVICE_NAME="salon-booking"
CRON_JOB_NAME="salon-booking-cron"
FIRESTORE_ROOT="salons/main"
SALON_CONFIG_REL="../../my-salon.json"
CONFIG_FILE="${REPO_DIR}/my-salon.json"

STATE_DIR="${ONE_OP_PLUS_STATE_DIR:-${HOME}/.one-op-plus}"
STATE_FILE="${STATE_DIR}/state"
TOTAL_STEPS=11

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
  echo "解決したあと、もう一度同じ1行を貼れば続きから進みます。"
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
      "${key}="*)
        val="${line#*=}"
        ;;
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
    fail_exit "入力が途中で終了しました。" "もう一度同じ1行を貼って、最初からやり直してください。"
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
    fail_exit "入力が途中で終了しました。" "もう一度同じ1行を貼って、最初からやり直してください。"
  fi
  echo ""
  _rs_input="${_rs_input%$'\r'}"
  printf -v "${_rs_var}" '%s' "${_rs_input}"
}

prompt_admin_password() {
  echo ""
  echo "店舗画面のログインに使う「合言葉」を決めてください（8文字以上）。"
  echo "※ 貼っても打っても画面には何も表示されません。それで正常です。"
  local pw1="" pw2=""
  while true; do
    read_secret "店舗画面の合言葉（8文字以上）: " pw1
    if [ "${#pw1}" -lt 8 ]; then
      echo "合言葉は8文字以上にしてください。もう一度入力してください。"
      continue
    fi
    case "${pw1}" in
      *,*)
        echo "合言葉にカンマ（,）は使えません。別の合言葉にしてください。"
        continue
        ;;
    esac
    read_secret "確認のため、もう一度同じ合言葉を入力してください: " pw2
    if [ "${pw1}" != "${pw2}" ]; then
      echo "1回目と2回目が一致しませんでした。もう一度最初から入力してください。"
      continue
    fi
    break
  done
  ADMIN_PASSWORD="${pw1}"
}

prompt_gmail_credentials() {
  echo ""
  echo "Gmail のアプリパスワードの作り方："
  echo "  1. Googleアカウントで2段階認証をオンにしてから https://myaccount.google.com/apppasswords を開く"
  echo "  2. アプリ名に「予約システム」と入力して「作成」を押す"
  echo "  3. 画面に出た16文字のアプリパスワードをコピーする（※普段のGmailのパスワードではありません）"
  echo ""

  local mail_raw="" mail_clean=""
  while true; do
    read_line "お知らせを受け取る Gmail アドレス: " mail_raw
    mail_clean="$(printf '%s' "${mail_raw}" | node -e '
      const fs = require("node:fs");
      const raw = fs.readFileSync(0, "utf8").trim().replace(/^[（）()「」『』【】\[\]〔〕<>＜＞〈〉《》"'\''“”‘’]+|[（）()「」『』【】\[\]〔〕<>＜＞〈〉《》"'\''“”‘’]+$/g, "").trim();
      process.stdout.write(raw);
    ')"
    if [ -z "${mail_clean}" ] || [[ "${mail_clean}" != *@*.* ]] || [[ "${mail_clean}" == *[[:space:]]* ]] || [[ "${mail_clean}" == *,* ]]; then
      echo "メールアドレスの形がおかしいようです（例: example@gmail.com）。もう一度入力してください。"
      continue
    fi
    break
  done
  OWNER_EMAIL="${mail_clean}"

  echo "※ 貼っても打っても画面には何も表示されません。それで正常です。"
  local pw_raw="" pw_clean=""
  while true; do
    read_secret "16文字のアプリパスワード: " pw_raw
    pw_clean="$(printf '%s' "${pw_raw}" | node -e '
      const fs = require("node:fs");
      const raw = fs.readFileSync(0, "utf8").replace(/[\s\u3000]+/g, "").replace(/^[（）()「」『』【】\[\]〔〕<>＜＞〈〉《》"'\''“”‘’]+|[（）()「」『』【】\[\]〔〕<>＜＞〈〉《》"'\''“”‘’]+$/g, "");
      process.stdout.write(raw);
    ')"
    if ! [[ "${pw_clean}" =~ ^[A-Za-z]{16}$ ]]; then
      echo "アプリパスワードは英字16文字のはずです（途中の空白は自動で消します）。普段のパスワードではなく、アプリパスワードを入れ直してください。"
      continue
    fi
    break
  done
  GMAIL_APP_PASSWORD="${pw_clean}"
}

generate_secret_token() {
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
}

echo "============================================================"
echo "  one-op-plus 予約システム インストーラー"
echo "============================================================"

# ------------------------------------------------------------------
# [1/11] 確認：gcloud とログインアカウントの確認
# ------------------------------------------------------------------
step_banner 1 "環境を確認しています…"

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

if ! command -v curl >/dev/null 2>&1; then
  fail_exit \
    "curl コマンドが見つかりませんでした。" \
    "Cloud Shell（https://shell.cloud.google.com/）で実行してください。"
fi

ACTIVE_ACCOUNT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n 1)"
if [ -z "${ACTIVE_ACCOUNT}" ]; then
  fail_exit \
    "Google Cloud にログインしているアカウントが見つかりませんでした。" \
    "Cloud Shell（https://shell.cloud.google.com/）で実行してください。"
fi
echo "ログイン中のアカウント: ${ACTIVE_ACCOUNT}"
state_set "LAST_STEP" "1"

# ------------------------------------------------------------------
# [2/11] 請求先アカウントの確認
# ------------------------------------------------------------------
step_banner 2 "請求先アカウントを確認しています…"

BILLING_ERR_FILE="$(mktemp "${TMPDIR:-/tmp}/oneop-billing.XXXXXX")"
if ! BILLING_LIST_OUT="$(gcloud billing accounts list --filter=open=true --format='value(name,displayName,currencyCode)' 2>"${BILLING_ERR_FILE}")"; then
  cat "${BILLING_ERR_FILE}"
  rm -f "${BILLING_ERR_FILE}"
  fail_exit \
    "請求先アカウントの一覧を取得できませんでした。" \
    "ログイン中のGoogleアカウントで請求先を確認してください。"
fi
rm -f "${BILLING_ERR_FILE}"

BILLING_IDS=()
BILLING_NAMES=()
BILLING_CURRENCIES=()
while IFS= read -r line; do
  [ -z "${line}" ] && continue
  b_name="" b_display="" b_currency=""
  IFS=$'\t' read -r b_name b_display b_currency <<< "${line}"
  b_id="${b_name#billingAccounts/}"
  [ -z "${b_id}" ] && continue
  BILLING_IDS+=("${b_id}")
  BILLING_NAMES+=("${b_display:-${b_id}}")
  BILLING_CURRENCIES+=("${b_currency:-JPY}")
done <<< "${BILLING_LIST_OUT}"

BILLING_COUNT="${#BILLING_IDS[@]}"
if [ "${BILLING_COUNT}" -eq 0 ]; then
  fail_exit \
    "有効な請求先アカウントが見つかりませんでした。" \
    "先にブラウザで https://console.cloud.google.com/billing/create を開き、クレジットカードを登録してください。
登録が終わったら、もう一度同じ1行を貼ってください。"
elif [ "${BILLING_COUNT}" -eq 1 ]; then
  BILLING_ACCOUNT_ID="${BILLING_IDS[0]}"
  BILLING_CURRENCY="${BILLING_CURRENCIES[0]}"
  echo "請求先アカウントを使います: ${BILLING_NAMES[0]}（${BILLING_ACCOUNT_ID}）"
else
  echo "有効な請求先アカウントが複数見つかりました。使うものの番号を選んでください："
  for i in "${!BILLING_IDS[@]}"; do
    echo "  $((i + 1))) ${BILLING_NAMES[$i]}（${BILLING_IDS[$i]}）"
  done
  chosen_idx=""
  while true; do
    read_line "番号を入力してください（1〜${BILLING_COUNT}）: " chosen_idx
    if [[ "${chosen_idx}" =~ ^[0-9]+$ ]] && [ "${chosen_idx}" -ge 1 ] && [ "${chosen_idx}" -le "${BILLING_COUNT}" ]; then
      break
    fi
    echo "1〜${BILLING_COUNT} の数字で入力してください。"
  done
  BILLING_ACCOUNT_ID="${BILLING_IDS[$((chosen_idx - 1))]}"
  BILLING_CURRENCY="${BILLING_CURRENCIES[$((chosen_idx - 1))]}"
  echo "選んだ請求先アカウント: ${BILLING_NAMES[$((chosen_idx - 1))]}（${BILLING_ACCOUNT_ID}）"
fi
state_set "LAST_STEP" "2"

# ------------------------------------------------------------------
# [3/11] プロジェクトの準備
# ------------------------------------------------------------------
step_banner 3 "プロジェクトを準備しています…"

PROJECT_ID="$(state_get "PROJECT_ID")"
SERVICE_EXISTS="false"
PRINTED_EXISTING_SERVICE="false"

if [ -n "${PROJECT_ID}" ]; then
  echo "前回使ったプロジェクトを使います: ${PROJECT_ID}"
else
  echo "Google Cloud のプロジェクトを選びます："
  echo "  1) 新しく作る（おすすめ）"
  echo "  2) 今あるプロジェクトIDを入れる"
  proj_choice=""
  while true; do
    read_line "番号を入力してください（1 または 2）[1]: " proj_choice
    [ -z "${proj_choice}" ] && proj_choice="1"
    if [ "${proj_choice}" = "1" ] || [ "${proj_choice}" = "2" ]; then
      break
    fi
    echo "1 か 2 を入力してください。"
  done

  if [ "${proj_choice}" = "1" ]; then
    RAND6="$(node -e "console.log(String(require('crypto').randomInt(0, 1000000)).padStart(6, '0'))")"
    PROJECT_ID="one-op-plus-${RAND6}"
    echo "新しいプロジェクトを作っています: ${PROJECT_ID}"
    CREATE_OUT="$(gcloud projects create "${PROJECT_ID}" --name="one-op-plus" 2>&1)"
    CREATE_RC=$?
    if [ "${CREATE_RC}" -ne 0 ]; then
      echo "${CREATE_OUT}"
      if printf '%s' "${CREATE_OUT}" | grep -qiE 'quota|limit|exceeded|maximum'; then
        fail_exit \
          "Google Cloud のプロジェクト数の上限に達しているため、新しく作れませんでした。" \
          "Google Cloud の画面（https://console.cloud.google.com/cloud-resource-manager）で使っていないプロジェクトをシャットダウンしてから、もう一度実行してください。"
      else
        fail_exit \
          "プロジェクト（${PROJECT_ID}）の作成に失敗しました。" \
          "上のエラー内容を確認し、権限やアカウントの状態を見直してください。"
      fi
    fi
    state_set "PROJECT_ID" "${PROJECT_ID}"
  else
    echo ""
    echo "※ いまお店で使っている本番のプロジェクトは選ばないでください。"
    while true; do
      read_line "今あるプロジェクトIDを入力してください: " PROJECT_ID
      PROJECT_ID="${PROJECT_ID#"${PROJECT_ID%%[![:space:]]*}"}"
      PROJECT_ID="${PROJECT_ID%"${PROJECT_ID##*[![:space:]]}"}"
      if [ -n "${PROJECT_ID}" ]; then
        break
      fi
      echo "プロジェクトIDが空です。もう一度入力してください。"
    done
    if gcloud run services describe "${SERVICE_NAME}" --region "${REGION}" --project "${PROJECT_ID}" --format='value(status.url)' >/dev/null 2>&1; then
      SERVICE_EXISTS="true"
      PRINTED_EXISTING_SERVICE="true"
      echo "すでに入っています。上書きせず、更新として進めます。"
    fi
    state_set "PROJECT_ID" "${PROJECT_ID}"
  fi
fi

# 請求先がまだ紐付いていなければ紐付ける
BILLING_ENABLED="$(gcloud billing projects describe "${PROJECT_ID}" --format='value(billingEnabled)' 2>/dev/null || true)"
if [ "${BILLING_ENABLED}" != "True" ] && [ "${BILLING_ENABLED}" != "true" ]; then
  echo "プロジェクトに請求先アカウントを紐付けています…"
  LINK_OUT="$(gcloud billing projects link "${PROJECT_ID}" --billing-account="${BILLING_ACCOUNT_ID}" 2>&1)"
  LINK_RC=$?
  if [ "${LINK_RC}" -ne 0 ]; then
    echo "${LINK_OUT}"
    fail_exit \
      "プロジェクト（${PROJECT_ID}）への請求先の紐付けに失敗しました。" \
      "プロジェクトIDと請求先アカウントの権限を確認してください。"
  fi
fi

if ! SET_PROJ_OUT="$(gcloud config set project "${PROJECT_ID}" 2>&1)"; then
  echo "${SET_PROJ_OUT}"
  fail_exit \
    "プロジェクト（${PROJECT_ID}）の切り替えに失敗しました。" \
    "プロジェクトIDが正しいか確認してください。"
fi

# 既にサービスが存在するか確認（再開時も含む）
if [ "${SERVICE_EXISTS}" != "true" ]; then
  if gcloud run services describe "${SERVICE_NAME}" --region "${REGION}" --format='value(status.url)' >/dev/null 2>&1; then
    SERVICE_EXISTS="true"
    if [ "${PRINTED_EXISTING_SERVICE}" != "true" ]; then
      echo "すでに入っています。上書きせず、更新として進めます。"
    fi
  fi
fi
state_set "LAST_STEP" "3"

# ------------------------------------------------------------------
# [4/11] 必要な機能をオンにする
# ------------------------------------------------------------------
step_banner 4 "必要な機能をオンにしています（1〜2分かかります）…"

if ! ENABLE_OUT="$(gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  firestore.googleapis.com \
  cloudscheduler.googleapis.com 2>&1)"; then
  echo "${ENABLE_OUT}"
  fail_exit \
    "Google Cloud の必要な機能をオンにできませんでした。" \
    "請求先アカウントが有効になっているか確認してください。"
fi
echo "必要な機能をオンにしました。"
state_set "LAST_STEP" "4"

# ------------------------------------------------------------------
# [5/11] 予算アラート（できれば。失敗しても止めない）
# ------------------------------------------------------------------
step_banner 5 "予算アラートを設定しています…"

case "${BILLING_CURRENCY}" in
  JPY|KRW) BUDGET_AMOUNT="500${BILLING_CURRENCY}" ;;
  "")      BUDGET_AMOUNT="500JPY" ;;
  *)       BUDGET_AMOUNT="5${BILLING_CURRENCY}" ;;
esac

BUDGET_DISPLAY_NAME="one-op-plus 予算アラート"
BUDGET_OK="false"

if gcloud services enable billingbudgets.googleapis.com >/dev/null 2>&1; then
  EXISTING_BUDGETS="$(gcloud billing budgets list --billing-account="${BILLING_ACCOUNT_ID}" --format='value(displayName)' 2>/dev/null || true)"
  if printf '%s\n' "${EXISTING_BUDGETS}" | grep -Fxq "${BUDGET_DISPLAY_NAME}"; then
    echo "予算アラートはすでに設定されています（通知だけで、自動では止まりません）。"
    BUDGET_OK="true"
  else
    if gcloud billing budgets create \
      --billing-account="${BILLING_ACCOUNT_ID}" \
      --display-name="${BUDGET_DISPLAY_NAME}" \
      --budget-amount="${BUDGET_AMOUNT}" \
      --threshold-rule=percent=0.5 \
      --threshold-rule=percent=0.9 \
      --threshold-rule=percent=1.0 >/dev/null 2>&1; then
      echo "予算アラート（${BUDGET_AMOUNT}・50% / 90% / 100% でメール通知）を設定しました。"
      echo "※ 予算アラートは通知だけで、自動では止まりません。"
      BUDGET_OK="true"
    fi
  fi
fi

if [ "${BUDGET_OK}" != "true" ]; then
  echo "予算アラートは自動で作れませんでした。必要なら https://console.cloud.google.com/billing の『予算とアラート』で作ってください（通知だけで、自動では止まりません）。"
fi
state_set "LAST_STEP" "5"

# ------------------------------------------------------------------
# [6/11] データベース（Firestore）の準備
# ------------------------------------------------------------------
step_banner 6 "データベースを作っています…"

DB_INFO="$(gcloud firestore databases describe --database="(default)" --format='value(locationId,freeTier)' 2>/dev/null || true)"
if [ -z "${DB_INFO}" ]; then
  if ! DB_CREATE_OUT="$(gcloud firestore databases create \
    --location="${REGION}" \
    --edition=standard \
    --type=firestore-native 2>&1)"; then
    echo "${DB_CREATE_OUT}"
    fail_exit \
      "Firestore データベースの作成に失敗しました。" \
      "少し待ってからもう一度実行するか、上のエラー内容を確認してください。"
  fi
  echo "データベースを作成しました。"
  DB_INFO="$(gcloud firestore databases describe --database="(default)" --format='value(locationId,freeTier)' 2>/dev/null || true)"
else
  echo "すでにあるデータベースを使います。"
fi

DB_LOCATION=""
DB_FREE_TIER=""
read -r DB_LOCATION DB_FREE_TIER <<< "${DB_INFO}"

if [ -n "${DB_LOCATION}" ] && [ "${DB_LOCATION}" != "${REGION}" ]; then
  fail_exit \
    "すでにあるデータベースのリージョンが ${REGION} ではありません（現在: ${DB_LOCATION}）。" \
    "別のプロジェクトを新しく作るか、データベースが未作成のプロジェクトを選んでください。
~/.one-op-plus/state を削除すると、プロジェクトを選び直せます。"
fi

DB_FREE_LOWER="$(printf '%s' "${DB_FREE_TIER}" | tr '[:upper:]' '[:lower:]')"
if [ "${DB_FREE_LOWER}" != "true" ]; then
  echo "※ 注意: 無料枠が付いていません。このまま使うと少額の料金がかかることがあります。"
fi
state_set "LAST_STEP" "6"

# ------------------------------------------------------------------
# [7/11] 権限の設定
# ------------------------------------------------------------------
step_banner 7 "権限を設定しています…"

PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)' 2>/dev/null)"
if [ -z "${PROJECT_NUMBER}" ]; then
  fail_exit \
    "プロジェクト番号を取得できませんでした。" \
    "プロジェクト（${PROJECT_ID}）の権限を確認してください。"
fi

COMPUTE_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
for role in "roles/datastore.user" "roles/run.builder"; do
  if ! IAM_OUT="$(gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${COMPUTE_SA}" \
    --role="${role}" \
    --quiet 2>&1)"; then
    echo "${IAM_OUT}"
    fail_exit \
      "サービスアカウントへの権限（${role}）の付与に失敗しました。" \
      "プロジェクトのオーナー権限があるか確認してください。"
  fi
done
echo "権限の設定が完了しました。"
state_set "LAST_STEP" "7"

# ------------------------------------------------------------------
# [8/11] お店の情報を聞く（my-salon.json がもうあれば飛ばす）
# ------------------------------------------------------------------
step_banner 8 "お店の設定を準備しています…"

ADMIN_PASSWORD=""
USE_GMAIL="false"
OWNER_EMAIL=""
GMAIL_APP_PASSWORD=""

if [ -f "${CONFIG_FILE}" ]; then
  echo "前に作った設定を使います（my-salon.json）。"
  if ! CHECK_OUT="$(node "${REPO_DIR}/scripts/check-config.cjs" "${CONFIG_FILE}" 2>&1)"; then
    echo "${CHECK_OUT}"
    echo ""
    echo "--- my-salon.json の中身 ---"
    cat "${CONFIG_FILE}"
    echo "----------------------------"
    fail_exit \
      "my-salon.json のチェックでエラーが見つかりました。" \
      "上のエラーと my-salon.json の中身を確認して直してください。"
  fi
  echo "${CHECK_OUT}"

  # 初回公開がまだ終わっていない場合は、秘密の値（合言葉・必要ならGmail）だけ聞く
  if [ "${SERVICE_EXISTS}" != "true" ]; then
    prompt_admin_password
    CFG_NOTIFY_OWNER="$(node -e '
      const fs = require("node:fs");
      try {
        const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.stdout.write((c.notify && c.notify.owner) || "");
      } catch (_) {}
    ' "${CONFIG_FILE}")"
    if [ "${CFG_NOTIFY_OWNER}" = "email" ]; then
      gmail_yn=""
      read_line "Gmail で予約のお知らせを受け取る設定を今入れますか？（Y/n）: " gmail_yn
      case "${gmail_yn}" in
        n|N|no|NO)
          echo "あとから bash ~/salon-booking-engine/install-mail.sh で設定できます。"
          ;;
        *)
          USE_GMAIL="true"
          prompt_gmail_credentials
          ;;
      esac
    fi
  fi
else
  SALON_NAME=""
  SALON_ADDRESS=""
  SALON_PHONE=""
  PHONE_BOOKING="false"
  NOTIFY_OWNER="none"

  while true; do
    echo ""
    echo "お店の情報を教えてください（メニューや営業時間は、公開後に店舗画面の『設定』で直せます）。"
    echo ""

    # 店名（必須）
    while true; do
      read_line "店名（必須）: " SALON_NAME
      trimmed_name="${SALON_NAME#"${SALON_NAME%%[![:space:]]*}"}"
      trimmed_name="${trimmed_name%"${trimmed_name##*[![:space:]]}"}"
      if [ -n "${trimmed_name}" ]; then
        break
      fi
      echo "店名は必ず入力してください。"
    done

    # 住所（任意）
    read_line "住所（入口ページに出ます。空のまま Enter で飛ばせます）: " SALON_ADDRESS

    # 電話番号（任意）
    read_line "電話番号（空のまま Enter で飛ばせます）: " SALON_PHONE

    # 電話予約（電話番号が空なら聞かずに false）
    PHONE_BOOKING="false"
    if [ -n "${SALON_PHONE}" ]; then
      pb_ans=""
      read_line "電話での予約を受けますか？（y/N）: " pb_ans
      case "${pb_ans}" in
        y|Y|yes|YES) PHONE_BOOKING="true" ;;
        *) PHONE_BOOKING="false" ;;
      esac
    fi

    # 店舗画面の合言葉（初回公開のときだけ聞く）
    ADMIN_PASSWORD=""
    if [ "${SERVICE_EXISTS}" != "true" ]; then
      prompt_admin_password
    fi

    # Gmail お知らせ
    USE_GMAIL="false"
    OWNER_EMAIL=""
    GMAIL_APP_PASSWORD=""
    NOTIFY_OWNER="none"
    echo ""
    gmail_ans=""
    read_line "Gmail で予約のお知らせを受け取りますか？（Y/n）: " gmail_ans
    case "${gmail_ans}" in
      n|N|no|NO)
        USE_GMAIL="false"
        NOTIFY_OWNER="none"
        echo "あとから bash ~/salon-booking-engine/install-mail.sh で設定できます。"
        ;;
      *)
        USE_GMAIL="true"
        NOTIFY_OWNER="email"
        if [ "${SERVICE_EXISTS}" != "true" ]; then
          prompt_gmail_credentials
        else
          echo "※ 既存の公開環境を更新するため、Gmail のパスワード設定が必要な場合はあとから bash ~/salon-booking-engine/install-mail.sh を実行してください。"
        fi
        ;;
    esac

    # 確認表示（秘密の値は出さない）
    echo ""
    echo "------------------------------------------------------------"
    echo "入力内容の確認："
    echo "  店名　　　　　: ${SALON_NAME}"
    echo "  住所　　　　　: ${SALON_ADDRESS:-（未入力）}"
    echo "  電話番号　　　: ${SALON_PHONE:-（未入力）}"
    if [ "${PHONE_BOOKING}" = "true" ]; then
      echo "  電話での予約　: 受ける"
    else
      echo "  電話での予約　: 受けない"
    fi
    if [ "${SERVICE_EXISTS}" != "true" ]; then
      echo "  店舗画面合言葉: 設定済み（画面には表示しません）"
    fi
    if [ "${USE_GMAIL}" = "true" ]; then
      if [ -n "${OWNER_EMAIL}" ]; then
        echo "  Gmail お知らせ: 使う（${OWNER_EMAIL}）"
      else
        echo "  Gmail お知らせ: 使う"
      fi
    else
      echo "  Gmail お知らせ: 使わない（あとから設定可能）"
    fi
    echo "------------------------------------------------------------"

    confirm_ans=""
    read_line "この内容で進めますか？（Y/n）: " confirm_ans
    case "${confirm_ans}" in
      n|N|no|NO)
        echo "もう一度最初から入力します。"
        continue
        ;;
      *)
        break
        ;;
    esac
  done

  if ! MAKE_OUT="$(SALON_NAME="${SALON_NAME}" \
    SALON_ADDRESS="${SALON_ADDRESS}" \
    SALON_PHONE="${SALON_PHONE}" \
    SALON_PHONE_BOOKING="${PHONE_BOOKING}" \
    SALON_NOTIFY_OWNER="${NOTIFY_OWNER}" \
    SALON_OUTPUT="${CONFIG_FILE}" \
    node "${REPO_DIR}/scripts/make-config.cjs" 2>&1)"; then
    echo "${MAKE_OUT}"
    fail_exit \
      "設定ファイル（my-salon.json）の作成に失敗しました。" \
      "住所や電話番号の長さ（住所120文字以内・電話番号20文字以内）などを確認してください。"
  fi
  echo "${MAKE_OUT}"

  if ! CHECK_OUT="$(node "${REPO_DIR}/scripts/check-config.cjs" "${CONFIG_FILE}" 2>&1)"; then
    echo "${CHECK_OUT}"
    echo ""
    echo "--- my-salon.json の中身 ---"
    cat "${CONFIG_FILE}"
    echo "----------------------------"
    fail_exit \
      "作った設定ファイル（my-salon.json）のチェックでエラーが出ました。" \
      "上のエラーと my-salon.json の中身を確認してください。"
  fi
  echo "${CHECK_OUT}"
fi
state_set "LAST_STEP" "8"

# ------------------------------------------------------------------
# [9/11] 公開（Cloud Run へデプロイ）
# ------------------------------------------------------------------
step_banner 9 "予約システムを公開しています（3〜5分かかります）…"

CANCEL_SECRET=""
ADMIN_TOKEN=""
SCHEDULER_TOKEN=""
FIRST_DEPLOY_DONE="false"

if [ "${SERVICE_EXISTS}" != "true" ]; then
  CANCEL_SECRET="$(generate_secret_token)"
  ADMIN_TOKEN="$(generate_secret_token)"
  SCHEDULER_TOKEN="$(generate_secret_token)"
  if [ -z "${CANCEL_SECRET}" ] || [ -z "${ADMIN_TOKEN}" ] || [ -z "${SCHEDULER_TOKEN}" ]; then
    fail_exit \
      "秘密の鍵の生成に失敗しました。" \
      "Node.js が正常に動作しているか確認してください。"
  fi

  ENV_VARS="SALON_CONFIG=${SALON_CONFIG_REL},FIRESTORE_ROOT=${FIRESTORE_ROOT},CANCEL_SECRET=${CANCEL_SECRET},ADMIN_TOKEN=${ADMIN_TOKEN},ADMIN_PASSWORD=${ADMIN_PASSWORD}"
  if [ "${USE_GMAIL}" = "true" ] && [ -n "${OWNER_EMAIL}" ] && [ -n "${GMAIL_APP_PASSWORD}" ]; then
    ENV_VARS="${ENV_VARS},OWNER_EMAIL=${OWNER_EMAIL},GMAIL_APP_PASSWORD=${GMAIL_APP_PASSWORD}"
  fi

  (
    cd "${REPO_DIR}" && \
    gcloud run deploy "${SERVICE_NAME}" \
      --source . \
      --region "${REGION}" \
      --allow-unauthenticated \
      --max-instances 1 \
      --quiet \
      --set-env-vars "${ENV_VARS}"
  )
  DEPLOY_RC=$?
  unset ENV_VARS CANCEL_SECRET ADMIN_PASSWORD GMAIL_APP_PASSWORD
  if [ "${DEPLOY_RC}" -ne 0 ]; then
    fail_exit \
      "予約システムの公開（Cloud Run デプロイ）に失敗しました。" \
      "上のエラーメッセージを確認してください。一時的な通信エラーの場合は、もう一度実行すると成功することがあります。"
  fi
  FIRST_DEPLOY_DONE="true"
else
  # 2回目以降：秘密の値は作らず聞かず、env なしで更新する（--set-env-vars は絶対に使わない）
  (
    cd "${REPO_DIR}" && \
    gcloud run deploy "${SERVICE_NAME}" \
      --source . \
      --region "${REGION}" \
      --quiet
  )
  DEPLOY_RC=$?
  if [ "${DEPLOY_RC}" -ne 0 ]; then
    fail_exit \
      "予約システムの更新（Cloud Run デプロイ）に失敗しました。" \
      "上のエラーメッセージを確認してください。"
  fi
fi
state_set "LAST_STEP" "9"

# ------------------------------------------------------------------
# [10/11] 仕上げ（PUBLIC_URL の設定と Cloud Scheduler ジョブ作成）
# ------------------------------------------------------------------
step_banner 10 "仕上げをしています（URLの設定と自動通知の準備）…"

SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --region "${REGION}" --format='value(status.url)' 2>/dev/null)"
if [ -z "${SERVICE_URL}" ]; then
  fail_exit \
    "公開した予約システムの URL を取得できませんでした。" \
    "Cloud Run の画面で salon-booking サービスが作成されているか確認してください。"
fi
state_set "SERVICE_URL" "${SERVICE_URL}"

CRON_EXISTS="false"
if gcloud scheduler jobs describe "${CRON_JOB_NAME}" --location="${REGION}" >/dev/null 2>&1; then
  CRON_EXISTS="true"
fi

if [ "${FIRST_DEPLOY_DONE}" = "true" ]; then
  if ! gcloud run services update "${SERVICE_NAME}" \
    --region "${REGION}" \
    --quiet \
    --update-env-vars "PUBLIC_URL=${SERVICE_URL},SCHEDULER_TOKEN=${SCHEDULER_TOKEN}"; then
    if [ -n "${ADMIN_TOKEN}" ]; then
      echo ""
      echo "※ 初回の非常用の鍵（ADMIN_TOKEN）は今回しか表示されません。念のためメモしてください："
      echo "  ${ADMIN_TOKEN}"
    fi
    fail_exit \
      "URL（PUBLIC_URL）と自動通知トークンの設定に失敗しました。" \
      "もう一度実行すると続きからやり直せます。"
  fi
  if [ "${CRON_EXISTS}" != "true" ]; then
    if ! gcloud scheduler jobs create http "${CRON_JOB_NAME}" \
      --location="${REGION}" \
      --schedule="*/5 * * * *" \
      --time-zone="Asia/Tokyo" \
      --http-method=POST \
      --uri="${SERVICE_URL}/api/cron/run-scheduled" \
      --headers="Authorization=Bearer ${SCHEDULER_TOKEN}" \
      --quiet; then
      if [ -n "${ADMIN_TOKEN}" ]; then
        echo ""
        echo "※ 初回の非常用の鍵（ADMIN_TOKEN）は今回しか表示されません。念のためメモしてください："
        echo "  ${ADMIN_TOKEN}"
      fi
      fail_exit \
        "自動通知用の定期実行（Cloud Scheduler）の作成に失敗しました。" \
        "少し待ってからもう一度実行してください。"
    fi
  fi
  unset SCHEDULER_TOKEN
else
  if [ "${CRON_EXISTS}" = "true" ]; then
    if ! gcloud run services update "${SERVICE_NAME}" \
      --region "${REGION}" \
      --quiet \
      --update-env-vars "PUBLIC_URL=${SERVICE_URL}"; then
      fail_exit \
        "URL（PUBLIC_URL）の更新に失敗しました。" \
        "もう一度実行してください。"
    fi
    echo "自動通知の定期実行（${CRON_JOB_NAME}）はすでにあるため、そのまま使います。"
  else
    # 2回目以降でもジョブがまだ無ければ、初回途中停止からの復帰として作成する
    SCHEDULER_TOKEN="$(generate_secret_token)"
    if ! gcloud run services update "${SERVICE_NAME}" \
      --region "${REGION}" \
      --quiet \
      --update-env-vars "PUBLIC_URL=${SERVICE_URL},SCHEDULER_TOKEN=${SCHEDULER_TOKEN}"; then
      fail_exit \
        "URL（PUBLIC_URL）と自動通知トークンの設定に失敗しました。" \
        "もう一度実行してください。"
    fi
    if ! gcloud scheduler jobs create http "${CRON_JOB_NAME}" \
      --location="${REGION}" \
      --schedule="*/5 * * * *" \
      --time-zone="Asia/Tokyo" \
      --http-method=POST \
      --uri="${SERVICE_URL}/api/cron/run-scheduled" \
      --headers="Authorization=Bearer ${SCHEDULER_TOKEN}" \
      --quiet; then
      fail_exit \
        "自動通知用の定期実行（Cloud Scheduler）の作成に失敗しました。" \
        "少し待ってからもう一度実行してください。"
    fi
    unset SCHEDULER_TOKEN
  fi
fi
state_set "LAST_STEP" "10"

# ------------------------------------------------------------------
# [11/11] 確認（入口ページが 200 を返すか）
# ------------------------------------------------------------------
step_banner 11 "公開できたか確認しています…"

HTTP_CODE="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 "${SERVICE_URL}" 2>/dev/null || echo "000")"
if [ "${HTTP_CODE}" != "200" ]; then
  echo ""
  echo "※ 入口ページの確認で 200 が返りませんでした（状態コード: ${HTTP_CODE}）。"
  echo "次のコマンドでログを見てください："
  echo "  gcloud run services logs read ${SERVICE_NAME} --region ${REGION} --limit 30"
  if [ "${FIRST_DEPLOY_DONE}" = "true" ] && [ -n "${ADMIN_TOKEN}" ]; then
    echo ""
    echo "※ 初回の非常用の鍵（ADMIN_TOKEN）は今回しか表示されません。念のためメモしてください："
    echo "  ${ADMIN_TOKEN}"
  fi
  fail_exit \
    "入口ページ（${SERVICE_URL}）の応答確認に失敗しました（状態コード: ${HTTP_CODE}）。" \
    "上のログ確認コマンドを実行して原因を確認してください。"
fi
echo "入口ページが正常に表示されることを確認しました（HTTP 200）。"
state_set "LAST_STEP" "11"

# ------------------------------------------------------------------
# 完了の枠表示
# ------------------------------------------------------------------
echo ""
echo "============================================================"
echo "  できあがりました"
echo "============================================================"
echo ""
echo "■ 入口ページ（お客様に教えるURL）"
echo "  ${SERVICE_URL}"
echo ""
echo "■ 店舗画面（合言葉でログイン）"
echo "  ${SERVICE_URL}/admin.html"
if [ "${FIRST_DEPLOY_DONE}" = "true" ] && [ -n "${ADMIN_TOKEN}" ]; then
  echo ""
  echo "■ 非常用の鍵（合言葉を忘れたときに使います。今回しか表示されないので必ずメモしてください）"
  echo "  ${ADMIN_TOKEN}"
fi
echo ""
echo "■ 次にやること"
echo "  ① 店舗画面の「設定」で、メニュー（「カット（仮）」を直す）・営業時間・定休日を自分の店に直す"
echo "  ② 自分で1件予約してキャンセルしてみる"
echo "  ③ LINE でも予約を受けるなら bash ~/salon-booking-engine/install-line.sh"
echo ""
echo "■ あとから変えたいとき"
echo "  店名・住所・電話番号・入口ページの文を変えたいときは、my-salon.json を直して"
echo "  bash ~/salon-booking-engine/update.sh"
echo "  を実行してください。"
echo "============================================================"
