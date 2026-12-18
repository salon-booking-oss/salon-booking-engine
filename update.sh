#!/usr/bin/env bash
# one-op-plus（salon-booking-engine）更新スクリプト
# プログラムを最新にし、my-salon.json を確認してから Cloud Run を更新します。
# 秘密の環境変数を消さないため、--set-env-vars は絶対に使わず env なしでデプロイします。

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGION="asia-northeast1"
SERVICE_NAME="salon-booking"
CONFIG_FILE="${REPO_DIR}/my-salon.json"
STATE_DIR="${ONE_OP_PLUS_STATE_DIR:-${HOME}/.one-op-plus}"
STATE_FILE="${STATE_DIR}/state"
TOTAL_STEPS=4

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
  echo "解決したあと、もう一度 bash ~/salon-booking-engine/update.sh を実行してください。"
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

echo "============================================================"
echo "  one-op-plus 予約システム 更新"
echo "============================================================"

# [1/4] 最新のプログラムを取り込む
step_banner 1 "最新のプログラムを取り込んでいます…"

if ! cd "${REPO_DIR}"; then
  fail_exit "フォルダ（${REPO_DIR}）に移動できませんでした。" "ファイルがあるか確認してください。"
fi

if ! GIT_CO_OUT="$(git checkout main 2>&1)"; then
  echo "${GIT_CO_OUT}"
  fail_exit \
    "git checkout main に失敗しました。" \
    "プログラムのファイルを手動で変更している場合は、元に戻してからもう一度実行してください。"
fi

if ! GIT_PULL_OUT="$(git pull 2>&1)"; then
  echo "${GIT_PULL_OUT}"
  fail_exit \
    "最新のプログラムの取得（git pull）に失敗しました。" \
    "ネットワークの状態や、変更の競合がないか確認してください。"
fi
echo "${GIT_PULL_OUT}"

# [2/4] my-salon.json を確認する
step_banner 2 "設定ファイル（my-salon.json）を確認しています…"

if [ ! -f "${CONFIG_FILE}" ]; then
  fail_exit \
    "my-salon.json が見つかりませんでした。" \
    "先に bash ~/salon-booking-engine/install.sh を実行してください。"
fi

if ! command -v node >/dev/null 2>&1; then
  fail_exit "node コマンドが見つかりませんでした。" "Cloud Shell（https://shell.cloud.google.com/）で実行してください。"
fi

if ! CHECK_OUT="$(node "${REPO_DIR}/scripts/check-config.cjs" "${CONFIG_FILE}" 2>&1)"; then
  echo "${CHECK_OUT}"
  fail_exit \
    "my-salon.json のチェックでエラーが見つかりました。" \
    "上のエラー内容を確認して my-salon.json を直してから、もう一度実行してください。"
fi
echo "${CHECK_OUT}"

# [3/4] プロジェクトを選ぶ
step_banner 3 "プロジェクトを確認しています…"

if ! command -v gcloud >/dev/null 2>&1; then
  fail_exit "gcloud コマンドが見つかりませんでした。" "Cloud Shell（https://shell.cloud.google.com/）で実行してください。"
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
  read_line "更新する Google Cloud のプロジェクトIDを入力してください: " PROJECT_ID
  PROJECT_ID="${PROJECT_ID#"${PROJECT_ID%%[![:space:]]*}"}"
  PROJECT_ID="${PROJECT_ID%"${PROJECT_ID##*[![:space:]]}"}"
  if [ -z "${PROJECT_ID}" ]; then
    fail_exit "プロジェクトIDが空です。" "先に install.sh を実行するか、正しいプロジェクトIDを入力してください。"
  fi
fi

if ! SET_OUT="$(gcloud config set project "${PROJECT_ID}" 2>&1)"; then
  echo "${SET_OUT}"
  fail_exit "プロジェクト（${PROJECT_ID}）の切り替えに失敗しました。" "プロジェクトIDが正しいか確認してください。"
fi
echo "対象プロジェクト: ${PROJECT_ID}"

# [4/4] env なしで更新デプロイ（--set-env-vars は絶対に使わない）
step_banner 4 "予約システムを更新しています（3〜5分かかります）…"

if ! (
  cd "${REPO_DIR}" && \
  gcloud run deploy "${SERVICE_NAME}" \
    --source . \
    --region "${REGION}" \
    --quiet
); then
  fail_exit \
    "予約システムの更新（Cloud Run デプロイ）に失敗しました。" \
    "上のエラーメッセージを確認してから、もう一度実行してください。"
fi

SERVICE_URL="$(state_get "SERVICE_URL")"
echo ""
echo "============================================================"
echo "  更新が終わりました！"
echo "============================================================"
if [ -n "${SERVICE_URL}" ]; then
  echo "入口ページ: ${SERVICE_URL}"
  echo "店舗画面　: ${SERVICE_URL}/admin.html"
fi
echo "============================================================"
