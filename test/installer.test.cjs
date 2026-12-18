'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..');

function makeSandboxRepo(tmpDir) {
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  for (const name of ['install.sh', 'install-mail.sh', 'install-line.sh', 'update.sh']) {
    const dst = path.join(repoDir, name);
    fs.copyFileSync(path.join(REPO_ROOT, name), dst);
    fs.chmodSync(dst, 0o755);
  }
  for (const dir of ['scripts', 'src', 'examples']) {
    fs.symlinkSync(path.join(REPO_ROOT, dir), path.join(repoDir, dir));
  }
  return repoDir;
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
}

function makeFakeGcloud(binDir, logFile) {
  const script = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${logFile}"
cmd="$1 $2 $3"
case "$cmd" in
  "auth list "*)
    echo "owner@example.com"
    exit 0
    ;;
  "billing accounts list"*)
    printf 'billingAccounts/012345-6789AB-CDEF01\\tMy Billing Account\\tJPY\\n'
    exit 0
    ;;
  "billing projects describe"*)
    if [ "\${FAKE_BILLING_ENABLED:-true}" = "true" ]; then
      echo "True"
      exit 0
    else
      echo "False"
      exit 0
    fi
    ;;
  "billing projects link"*)
    exit 0
    ;;
  "billing budgets list"*)
    exit 0
    ;;
  "billing budgets create"*)
    exit 0
    ;;
  "projects create "*)
    exit 0
    ;;
  "projects describe "*)
    echo "123456789012"
    exit 0
    ;;
  "projects add-iam-policy-binding"*)
    exit 0
    ;;
  "config set project"*)
    exit 0
    ;;
  "config get-value project"*)
    echo "\${FAKE_PROJECT_ID:-one-op-plus-123456}"
    exit 0
    ;;
  "services enable "*)
    exit 0
    ;;
  "firestore databases describe"*)
    if [ "\${FAKE_DB_EXISTS:-true}" = "true" ]; then
      printf 'asia-northeast1\\tTrue\\n'
      exit 0
    fi
    if [ -f "\${FAKE_MARKER_DIR}/db-created" ]; then
      printf 'asia-northeast1\\tTrue\\n'
      exit 0
    fi
    exit 1
    ;;
  "firestore databases create"*)
    touch "\${FAKE_MARKER_DIR}/db-created"
    exit 0
    ;;
  "run services describe"*)
    if [ "\${FAKE_SERVICE_EXISTS:-false}" = "true" ] || [ -f "\${FAKE_MARKER_DIR}/service-deployed" ]; then
      echo "https://salon-booking-test-an.a.run.app"
      exit 0
    fi
    exit 1
    ;;
  "run deploy "*)
    touch "\${FAKE_MARKER_DIR}/service-deployed"
    exit 0
    ;;
  "run services update"*)
    exit 0
    ;;
  "scheduler jobs describe"*)
    if [ "\${FAKE_CRON_EXISTS:-false}" = "true" ] || [ -f "\${FAKE_MARKER_DIR}/cron-created" ]; then
      echo "salon-booking-cron"
      exit 0
    fi
    exit 1
    ;;
  "scheduler jobs create"*)
    touch "\${FAKE_MARKER_DIR}/cron-created"
    exit 0
    ;;
esac
exit 0
`;
  writeExecutable(path.join(binDir, 'gcloud'), script);
}

function makeFakeCurl(binDir) {
  writeExecutable(path.join(binDir, 'curl'), '#!/usr/bin/env bash\nprintf "200"\nexit 0\n');
}

function makeFakeGit(binDir, logFile) {
  writeExecutable(
    path.join(binDir, 'git'),
    `#!/usr/bin/env bash\nprintf 'git %s\\n' "$*" >> "${logFile}"\necho "Already up to date."\nexit 0\n`
  );
}

test('shell scripts pass bash -n syntax check', () => {
  const scripts = ['install.sh', 'install-mail.sh', 'install-line.sh', 'update.sh'].map(f => path.join(REPO_ROOT, f));
  const res = spawnSync('bash', ['-n', ...scripts], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
});

test('install.sh (2nd+ run with existing service): never passes --set-env-vars to run deploy and keeps my-salon.json & cron job', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-second-run-'));
  try {
    const repoDir = makeSandboxRepo(tmpDir);
    const binDir = path.join(tmpDir, 'bin');
    const stateDir = path.join(tmpDir, 'state');
    const markerDir = path.join(tmpDir, 'markers');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });

    const gcloudLog = path.join(tmpDir, 'gcloud.log');
    makeFakeGcloud(binDir, gcloudLog);
    makeFakeCurl(binDir);

    // Prepare existing state and existing valid my-salon.json
    fs.writeFileSync(path.join(stateDir, 'state'), 'PROJECT_ID=one-op-plus-654321\nLAST_STEP=11\n', 'utf8');
    const existingCfg = path.join(repoDir, 'my-salon.json');
    const mk = spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'scripts', 'make-config.cjs'),
      '--name', '既存の美容室',
      '--notify-owner', 'none',
      '--output', existingCfg
    ], { encoding: 'utf8' });
    assert.equal(mk.status, 0, mk.stderr);
    const originalCfgText = fs.readFileSync(existingCfg, 'utf8');

    const res = spawnSync('bash', [path.join(repoDir, 'install.sh')], {
      encoding: 'utf8',
      input: '',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        HOME: tmpDir,
        ONE_OP_PLUS_STATE_DIR: stateDir,
        FAKE_MARKER_DIR: markerDir,
        FAKE_SERVICE_EXISTS: 'true',
        FAKE_DB_EXISTS: 'true',
        FAKE_CRON_EXISTS: 'true',
        FAKE_BILLING_ENABLED: 'true'
      }
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const calls = fs.readFileSync(gcloudLog, 'utf8').trim().split('\n');
    const deployCalls = calls.filter(line => line.startsWith('run deploy '));
    assert.equal(deployCalls.length, 1, `expected 1 run deploy call, got: ${JSON.stringify(deployCalls)}`);
    assert.equal(deployCalls[0].includes('--set-env-vars'), false, `run deploy must NOT use --set-env-vars: ${deployCalls[0]}`);
    assert.equal(calls.some(line => line.includes('--set-env-vars')), false, `no gcloud call may use --set-env-vars: ${calls.join('\n')}`);
    assert.equal(calls.some(line => line.startsWith('scheduler jobs create')), false, 'existing cron job must not be recreated');
    assert.equal(fs.readFileSync(existingCfg, 'utf8'), originalCfgText, 'existing my-salon.json must not be overwritten');
    assert.match(res.stdout, /前に作った設定を使います/);
    assert.match(res.stdout, /できあがりました/);
    assert.doesNotMatch(res.stdout, /非常用の鍵/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install.sh (1st run): creates config, sets initial env vars & cron job, never writes secrets to state or stdout', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-first-run-'));
  try {
    const repoDir = makeSandboxRepo(tmpDir);
    const binDir = path.join(tmpDir, 'bin');
    const stateDir = path.join(tmpDir, 'state');
    const markerDir = path.join(tmpDir, 'markers');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });

    const gcloudLog = path.join(tmpDir, 'gcloud.log');
    makeFakeGcloud(binDir, gcloudLog);
    makeFakeCurl(binDir);

    const adminPass = 'SecretPass1234';
    const appPass = 'abcd efgh ijkl mnop';
    const stdinLines = [
      '1',                      // 新しくプロジェクトを作る
      'ヘアサロン ひまわり',      // 店名
      '東京都渋谷区1-2-3',       // 住所
      '03-1234-5678',           // 電話番号
      'n',                      // 電話予約なし
      adminPass,                // 合言葉 1回目
      adminPass,                // 合言葉 2回目
      'Y',                      // Gmail 使う
      'owner@example.com',      // Gmail アドレス
      appPass,                  // アプリパスワード（空白入り）
      'Y'                       // 確認 OK
    ].join('\n') + '\n';

    const res = spawnSync('bash', [path.join(repoDir, 'install.sh')], {
      encoding: 'utf8',
      input: stdinLines,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        HOME: tmpDir,
        ONE_OP_PLUS_STATE_DIR: stateDir,
        FAKE_MARKER_DIR: markerDir,
        FAKE_SERVICE_EXISTS: 'false',
        FAKE_DB_EXISTS: 'false',
        FAKE_CRON_EXISTS: 'false',
        FAKE_BILLING_ENABLED: 'false'
      }
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

    // Verify my-salon.json was created and valid
    const cfgPath = path.join(repoDir, 'my-salon.json');
    assert.equal(fs.existsSync(cfgPath), true);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(cfg.salon.name, 'ヘアサロン ひまわり');
    assert.equal(cfg.notify.owner, 'email');
    assert.equal(cfg.notify.customer.email, true);
    assert.equal('ai' in cfg, false);

    // Verify gcloud calls
    const calls = fs.readFileSync(gcloudLog, 'utf8').trim().split('\n');
    const deployCall = calls.find(line => line.startsWith('run deploy '));
    assert.ok(deployCall, 'expected run deploy call');
    assert.match(deployCall, /--set-env-vars/);
    assert.match(deployCall, /SALON_CONFIG=\.\.\/\.\.\/my-salon\.json/);
    assert.match(deployCall, /FIRESTORE_ROOT=salons\/main/);
    assert.match(deployCall, /CANCEL_SECRET=/);
    assert.match(deployCall, /ADMIN_TOKEN=/);
    assert.match(deployCall, /ADMIN_PASSWORD=SecretPass1234/);
    assert.match(deployCall, /OWNER_EMAIL=owner@example\.com/);
    assert.match(deployCall, /GMAIL_APP_PASSWORD=abcdefghijklmnop/);

    const updateCall = calls.find(line => line.startsWith('run services update '));
    assert.ok(updateCall, 'expected run services update call');
    assert.match(updateCall, /--update-env-vars PUBLIC_URL=https:\/\/salon-booking-test-an\.a\.run\.app,SCHEDULER_TOKEN=/);

    const cronCall = calls.find(line => line.startsWith('scheduler jobs create http salon-booking-cron'));
    assert.ok(cronCall, 'expected scheduler jobs create call');
    assert.match(cronCall, /--location=asia-northeast1/);
    assert.match(cronCall, /--time-zone=Asia\/Tokyo/);

    // Verify secrets are NOT in state file or stdout (except ADMIN_TOKEN once in final box)
    const stateText = fs.readFileSync(path.join(stateDir, 'state'), 'utf8');
    assert.match(stateText, /PROJECT_ID=one-op-plus-\d{6}/);
    assert.match(stateText, /SERVICE_URL=https:\/\/salon-booking-test-an\.a\.run\.app/);
    for (const secret of [adminPass, 'abcdefghijklmnop', 'CANCEL_SECRET', 'ADMIN_TOKEN', 'SCHEDULER_TOKEN']) {
      assert.equal(stateText.includes(secret), false, `state file must not contain ${secret}`);
    }
    assert.equal(res.stdout.includes(adminPass), false, 'stdout must not leak ADMIN_PASSWORD');
    assert.equal(res.stdout.includes('abcdefghijklmnop'), false, 'stdout must not leak GMAIL_APP_PASSWORD');
    assert.match(res.stdout, /できあがりました/);
    assert.match(res.stdout, /非常用の鍵/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('update.sh: runs git pull, check-config, and deploys without --set-env-vars', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-update-'));
  try {
    const repoDir = makeSandboxRepo(tmpDir);
    const binDir = path.join(tmpDir, 'bin');
    const stateDir = path.join(tmpDir, 'state');
    const markerDir = path.join(tmpDir, 'markers');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });

    const gcloudLog = path.join(tmpDir, 'gcloud.log');
    const gitLog = path.join(tmpDir, 'git.log');
    makeFakeGcloud(binDir, gcloudLog);
    makeFakeGit(binDir, gitLog);

    fs.writeFileSync(path.join(stateDir, 'state'), 'PROJECT_ID=one-op-plus-999999\nSERVICE_URL=https://salon-booking-test-an.a.run.app\n', 'utf8');
    const cfgPath = path.join(repoDir, 'my-salon.json');
    const mk = spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'scripts', 'make-config.cjs'),
      '--name', '更新テスト美容室',
      '--notify-owner', 'none',
      '--output', cfgPath
    ], { encoding: 'utf8' });
    assert.equal(mk.status, 0, mk.stderr);

    const res = spawnSync('bash', [path.join(repoDir, 'update.sh')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        HOME: tmpDir,
        ONE_OP_PLUS_STATE_DIR: stateDir,
        FAKE_MARKER_DIR: markerDir
      }
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const gitCalls = fs.readFileSync(gitLog, 'utf8').trim().split('\n');
    assert.ok(gitCalls.includes('git checkout main'));
    assert.ok(gitCalls.includes('git pull'));

    const gcloudCalls = fs.readFileSync(gcloudLog, 'utf8').trim().split('\n');
    const deployCall = gcloudCalls.find(line => line.startsWith('run deploy '));
    assert.ok(deployCall, 'expected run deploy call');
    assert.equal(deployCall.includes('--set-env-vars'), false, `update.sh must NOT use --set-env-vars: ${deployCall}`);
    assert.equal(deployCall.includes('--update-env-vars'), false, `update.sh must deploy without env flags: ${deployCall}`);
    assert.equal(gcloudCalls.some(line => line.includes('--set-env-vars')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install-mail.sh: updates OWNER_EMAIL & GMAIL_APP_PASSWORD via --update-env-vars without touching my-salon.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-mail-'));
  try {
    const repoDir = makeSandboxRepo(tmpDir);
    const binDir = path.join(tmpDir, 'bin');
    const stateDir = path.join(tmpDir, 'state');
    const markerDir = path.join(tmpDir, 'markers');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });

    const gcloudLog = path.join(tmpDir, 'gcloud.log');
    makeFakeGcloud(binDir, gcloudLog);

    fs.writeFileSync(path.join(stateDir, 'state'), 'PROJECT_ID=one-op-plus-111111\nSERVICE_URL=https://salon-booking-test-an.a.run.app\n', 'utf8');
    const cfgPath = path.join(repoDir, 'my-salon.json');
    fs.writeFileSync(cfgPath, '{"unchanged":true}\n', 'utf8');

    const res = spawnSync('bash', [path.join(repoDir, 'install-mail.sh')], {
      encoding: 'utf8',
      input: 'salon@example.com\nabcd efgh ijkl mnop\n',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        HOME: tmpDir,
        ONE_OP_PLUS_STATE_DIR: stateDir,
        FAKE_MARKER_DIR: markerDir
      }
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const calls = fs.readFileSync(gcloudLog, 'utf8').trim().split('\n');
    const updateCall = calls.find(line => line.startsWith('run services update '));
    assert.ok(updateCall);
    assert.match(updateCall, /--update-env-vars OWNER_EMAIL=salon@example\.com,GMAIL_APP_PASSWORD=abcdefghijklmnop/);
    assert.equal(calls.some(line => line.includes('--set-env-vars')), false);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"unchanged":true}\n');
    assert.equal(res.stdout.includes('abcdefghijklmnop'), false);
    assert.match(res.stdout, /店舗画面の『設定』→お知らせ/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install-line.sh: strips brackets, updates via --update-env-vars, supports 401 secret retry and step resume', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-line-'));
  try {
    const repoDir = makeSandboxRepo(tmpDir);
    const binDir = path.join(tmpDir, 'bin');
    const stateDir = path.join(tmpDir, 'state');
    const markerDir = path.join(tmpDir, 'markers');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });

    const gcloudLog = path.join(tmpDir, 'gcloud.log');
    makeFakeGcloud(binDir, gcloudLog);

    fs.writeFileSync(
      path.join(stateDir, 'state'),
      'PROJECT_ID=one-op-plus-222222\nSERVICE_URL=https://salon-booking-test-an.a.run.app\n',
      'utf8'
    );

    const stdinLines = [
      '', '', '', '', '', '', '',         // Steps 1-7 Enter
      '（2000000001-AbCdEf12）',           // Step 8 LIFF ID with full-width brackets
      '「1234567890」',                    // Step 8 LINE Login Channel ID with brackets
      'lineAccessTokenSecretValue123',    // Step 8 Channel access token
      'wrongSecretValue',                 // Step 8 Channel secret
      'n',                                // Step 9 Verification failed (401)
      'Y',                                // Step 9 Re-enter channel secret only
      'fixedSecretValue',                 // Step 9 New channel secret
      'Y',                                // Step 9 Verification succeeded
      '',                                 // Step 10 Enter
      ''                                  // Step 11 Enter
    ].join('\n') + '\n';

    const res = spawnSync('bash', [path.join(repoDir, 'install-line.sh')], {
      encoding: 'utf8',
      input: stdinLines,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        HOME: tmpDir,
        ONE_OP_PLUS_STATE_DIR: stateDir,
        FAKE_MARKER_DIR: markerDir
      }
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const calls = fs.readFileSync(gcloudLog, 'utf8').trim().split('\n');
    assert.equal(calls.some(line => line.includes('--set-env-vars')), false);
    const updateCalls = calls.filter(line => line.startsWith('run services update '));
    assert.equal(updateCalls.length, 2);
    assert.match(
      updateCalls[0],
      /--update-env-vars LIFF_ID=2000000001-AbCdEf12,LINE_LOGIN_CHANNEL_ID=1234567890,LINE_CHANNEL_ACCESS_TOKEN=lineAccessTokenSecretValue123,LINE_CHANNEL_SECRET=wrongSecretValue/
    );
    assert.match(updateCalls[1], /--update-env-vars LINE_CHANNEL_SECRET=fixedSecretValue/);

    // Verify URLs on standalone lines & LIFF links
    assert.match(res.stdout, /^https:\/\/salon-booking-test-an\.a\.run\.app\/booking\.html$/m);
    assert.match(res.stdout, /^https:\/\/salon-booking-test-an\.a\.run\.app\/api\/line\/webhook$/m);
    assert.match(res.stdout, /^https:\/\/liff\.line\.me\/2000000001-AbCdEf12$/m);
    assert.match(res.stdout, /^https:\/\/liff\.line\.me\/2000000001-AbCdEf12\/mypage\.html$/m);

    // Verify secrets are not leaked to stdout or state
    const stateText = fs.readFileSync(path.join(stateDir, 'state'), 'utf8');
    assert.match(stateText, /LINE_LAST_STEP=11/);
    assert.match(stateText, /LIFF_ID=2000000001-AbCdEf12/);
    for (const secret of ['lineAccessTokenSecretValue123', 'wrongSecretValue', 'fixedSecretValue']) {
      assert.equal(stateText.includes(secret), false);
      assert.equal(res.stdout.includes(secret), false);
    }

    // Resume test: start at step 10 using saved state
    const resume = spawnSync('bash', [path.join(repoDir, 'install-line.sh')], {
      encoding: 'utf8',
      input: '10\n\n\n',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        HOME: tmpDir,
        ONE_OP_PLUS_STATE_DIR: stateDir,
        FAKE_MARKER_DIR: markerDir
      }
    });
    assert.equal(resume.status, 0, `stdout:\n${resume.stdout}\nstderr:\n${resume.stderr}`);
    assert.match(resume.stdout, /どこから始めますか？（1〜11）/);
    assert.match(resume.stdout, /\[10\/11\]/);
    assert.doesNotMatch(resume.stdout, /\[1\/11\]/);
    assert.match(resume.stdout, /^https:\/\/liff\.line\.me\/2000000001-AbCdEf12$/m);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
