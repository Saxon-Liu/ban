const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');
const {
  ENV_LOCAL_FILENAME,
  DEFAULT_PASSWORD_KEY,
  RESET_CODE_KEY,
  MIN_SECRET_LENGTH,
  loadAuthConfig,
  validateSecretValue,
  validateAuthConfig,
  writeEnvLocalConfig,
} = require('./auth-config-loader');

const projectRoot = path.resolve(__dirname, '..');
const checkOnly = process.argv.includes('--check-only');

function describeSources(sources) {
  const unique = Array.from(new Set(Object.values(sources).filter(Boolean)));
  if (unique.length === 0) return '未知';
  return unique
    .map((src) => (src === 'process.env' ? '环境变量' : src))
    .join(' + ');
}

function assertEnvLocalIgnored() {
  const gitDir = path.join(projectRoot, '.git');
  if (!fs.existsSync(gitDir)) {
    return;
  }

  const check = spawnSync('git', ['check-ignore', '-q', ENV_LOCAL_FILENAME], {
    cwd: projectRoot,
    stdio: 'ignore',
    windowsHide: true,
  });

  if (check.error) {
    return;
  }

  if (check.status !== 0) {
    console.error(`[auth-config] 安全检查失败：${ENV_LOCAL_FILENAME} 未被 .gitignore 忽略！`);
    console.error('[auth-config] 请确认 .gitignore 包含 `.env.*` 或 `.env.local`，避免本地密码被提交到仓库。');
    process.exit(1);
  }
}

function promptMaskedInput(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;

    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      const rl = readline.createInterface({ input: stdin, output: stdout });
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
      return;
    }

    stdout.write(question);
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const chars = [];

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of Array.from(chunk)) {
        if (ch === '\u0003') {
          cleanup();
          stdout.write('\n');
          reject(new Error('CANCELLED'));
          return;
        }

        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(chars.join('').trim());
          return;
        }

        if (ch === '\u007f' || ch === '\b') {
          if (chars.length > 0) {
            chars.pop();
            stdout.write('\b \b');
          }
          continue;
        }

        if (ch < ' ') {
          continue;
        }

        chars.push(ch);
        stdout.write('*');
      }
    };

    stdin.on('data', onData);
  });
}

async function promptConfirmedSecret(label, hint) {
  for (;;) {
    const first = await promptMaskedInput(`请输入${label}（${hint}）：`);
    const error = validateSecretValue(label, first);
    if (error) {
      console.log(`  [提示] ${error}，请重新输入。`);
      continue;
    }

    const confirm = await promptMaskedInput(`请再次确认${label}：`);
    if (confirm !== first) {
      console.log(`  [提示] 两次输入的${label}不一致，请重新输入。`);
      continue;
    }

    return first;
  }
}

function printNonInteractiveError(validation) {
  console.error('[auth-config] 打包前安全配置检查未通过：');
  for (const err of validation.errors) {
    console.error(`  - ${err}`);
  }
  console.error('');
  console.error('处理方式：');
  console.error(`  1. 本地打包：在交互式终端运行 \`npm run menu -- check:auth-config\` 引导生成 ${ENV_LOCAL_FILENAME}，或参考 .env.example 手动创建 ${ENV_LOCAL_FILENAME}。`);
  console.error(`  2. CI / GitHub Actions：在仓库 Secrets 中配置 ${DEFAULT_PASSWORD_KEY} 和 ${RESET_CODE_KEY} 并传入构建环境变量。`);
}

async function main() {
  const config = loadAuthConfig(projectRoot);
  const validation = validateAuthConfig(config);

  if (config.envLocalExists) {
    assertEnvLocalIgnored();
  }

  if (validation.valid) {
    console.log(`[auth-config] 安全配置校验通过（来源：${describeSources(config.sources)}）`);
    return;
  }

  const isInteractive =
    !checkOnly &&
    Boolean(process.stdin.isTTY) &&
    Boolean(process.stdout.isTTY) &&
    process.env.CI !== 'true';

  if (!isInteractive) {
    printNonInteractiveError(validation);
    process.exit(1);
  }

  assertEnvLocalIgnored();

  console.log('');
  console.log('============================================================');
  console.log(' 打包前安全配置引导');
  console.log('============================================================');
  if (!config.envLocalExists) {
    console.log(`未检测到本地配置文件 ${ENV_LOCAL_FILENAME}，将引导输入并自动生成。`);
  } else {
    console.log(`检测到本地配置不完整，将补充以下缺失项并写入 ${ENV_LOCAL_FILENAME}：`);
    for (const err of validation.errors) {
      console.log(`  - ${err}`);
    }
  }
  console.log(`说明：${ENV_LOCAL_FILENAME} 已被 .gitignore 忽略，仅保存在本机，不会上传到 Git 仓库。`);
  console.log('');

  const updates = {};

  if (validation.missing.includes(DEFAULT_PASSWORD_KEY)) {
    updates[DEFAULT_PASSWORD_KEY] = await promptConfirmedSecret(
      '默认登录密码',
      `至少 ${MIN_SECRET_LENGTH} 位`
    );
  }

  if (validation.missing.includes(RESET_CODE_KEY)) {
    updates[RESET_CODE_KEY] = await promptConfirmedSecret(
      '密码恢复码',
      `至少 ${MIN_SECRET_LENGTH} 位，建议 6 位以上，忘记密码时使用`
    );
  }

  const writtenPath = writeEnvLocalConfig(projectRoot, updates);
  assertEnvLocalIgnored();

  const recheck = validateAuthConfig(loadAuthConfig(projectRoot));
  if (!recheck.valid) {
    printNonInteractiveError(recheck);
    process.exit(1);
  }

  console.log('');
  console.log(`[auth-config] 已生成本地配置文件：${path.relative(projectRoot, writtenPath)}`);
  console.log('[auth-config] 该文件已被 .gitignore 忽略，请妥善保管默认密码和恢复码。');
  console.log('');
}

main().catch((error) => {
  if (error && error.message === 'CANCELLED') {
    console.error('[auth-config] 已取消配置输入，终止本次打包。');
    process.exit(1);
  }
  console.error('[auth-config] 执行失败:', error);
  process.exit(1);
});
