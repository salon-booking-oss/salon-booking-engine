'use strict';
// Cleans the secret / id settings before the server uses them, and explains in Japanese what looks wrong.
//
// AIs often hand out templates like 「LIFF_ID=（ここにLIFF_ID）」, and people paste the real value inside the
// brackets: LIFF_ID=（2013080144-xxxxxxxx）. A full-width 「（」 in an API key breaks every AI call
// ("Cannot convert argument to a ByteString ... 65288"), and a LIFF ID in brackets leaves the LINE button stuck.
//
// So: spaces (also full-width) and brackets / quotes around the value are removed and logged by name.
// What cannot be fixed safely (Japanese left inside, sk-sk-, a LIFF ID of the wrong shape ...) is only warned about.
// Values are never written to the log. Nothing here stops the server: bookings keep working.

// Settings that are always a single ASCII token (keys, ids, tokens, addresses, model names).
// Paths (SALON_CONFIG, DATA_FILE) are left alone: a folder name may be Japanese.
const TOKEN_KEYS = [
  'LIFF_ID', 'LINE_LOGIN_CHANNEL_ID', 'LINE_CHANNEL_ACCESS_TOKEN', 'LINE_CHANNEL_SECRET', 'OWNER_LINE_USER_ID',
  'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_MODEL', 'GEMINI_MODEL', 'GEMINI_VERTEX_PROJECT', 'OPENAI_MODEL',
  'OWNER_EMAIL', 'OWNER_EMAIL_TO', 'GMAIL_APP_PASSWORD', 'ADMIN_TOKEN', 'SCHEDULER_TOKEN', 'CANCEL_SECRET', 'PUBLIC_URL', 'FIRESTORE_ROOT'
];
// Brackets and quotes that end up around a value: （）()「」『』【】[]〔〕<>＜＞〈〉《》"'“”‘’
const WRAP = '（）()「」『』【】[]〔〕<>＜＞〈〉《》"\'“”‘’';
const isWrap = ch => WRAP.includes(ch);
const isSpace = ch => /\s/.test(ch); // \s covers the full-width space U+3000 too

function trimToken(value) {
  const removed = [];
  const note = ch => { const label = isSpace(ch) ? (ch === '　' ? '全角空白' : '空白') : ch; if (!removed.includes(label)) removed.push(label); };
  let s = value, start = 0, end = s.length;
  while (start < end && (isSpace(s[start]) || isWrap(s[start]))) note(s[start++]);
  while (end > start && (isSpace(s[end - 1]) || isWrap(s[end - 1]))) note(s[--end]);
  return { value: s.slice(start, end), removed };
}

const SHAPES = {
  LIFF_ID: [/^\d+-[A-Za-z0-9]+$/, 'LIFF ID は「2000000000-AbCdEfGh」のような、数字・ハイフン・英数字の形です。LINE Developers の LIFF タブからコピーし直してください'],
  LINE_LOGIN_CHANNEL_ID: [/^\d+$/, 'チャネルIDは数字だけです。LINEログインチャネルの「チャネル基本設定」からコピーし直してください'],
  OWNER_LINE_USER_ID: [/^U[0-9a-f]{32}$/, 'ユーザーIDは U から始まる33文字です。Messaging API チャネルの「チャネル基本設定」の「あなたのユーザーID」をコピーし直してください']
};

// Returns { env: cleaned copy, notices: [info lines], warnings: [warning lines] }. The input object is not changed.
function checkEnv(env) {
  const out = { ...env };
  const notices = [], warnings = [];
  for (const key of TOKEN_KEYS) {
    if (typeof out[key] !== 'string' || out[key] === '') continue;
    const { value, removed } = trimToken(out[key]);
    if (removed.length) {
      out[key] = value;
      notices.push(`${key} の前後にあった ${removed.join(' ')} を外しました（値はそのまま使います）`);
    }
    if (!value) { warnings.push(`${key} が空です（カッコや空白しか入っていませんでした）。値を入れ直してください`); continue; }
    if (/[^\x21-\x7e\s]/.test(value)) {
      warnings.push(`${key} に日本語や全角の文字が残っています。見本の文字（「ここに〜」など）を消して、コピーした値だけにしてください`);
      continue;
    }
    if (/\s/.test(value) && key !== 'GMAIL_APP_PASSWORD') warnings.push(`${key} の途中に空白が入っています。1行につながった値をコピーし直してください`);
    if (/^sk-(?:ant-|proj-)?sk-/.test(value)) warnings.push(`${key} の先頭が「sk-sk-」のように二重になっています。見本の sk- を消して、sk- が1回だけになるようにしてください`);
    if (key === 'GMAIL_APP_PASSWORD' && !/^[A-Za-z]{16}$/.test(value.replace(/\s+/g, ''))) {
      warnings.push('GMAIL_APP_PASSWORD は英字16文字のはずです（間の空白はあってもOK）。Googleアカウントの「アプリパスワード」をコピーし直してください。普段のGmailのパスワードではありません');
    }
    const shape = SHAPES[key];
    if (shape && !shape[0].test(value)) warnings.push(`${key} の形がおかしいようです。${shape[1]}`);
  }
  return { env: out, notices, warnings };
}

module.exports = { checkEnv, TOKEN_KEYS };
