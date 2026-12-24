const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ENV_LOCAL_FILENAME = '.env.local';
const ENV_FALLBACK_FILENAME = '.env';
const DEFAULT_PASSWORD_KEY = 'APP_DEFAULT_PASSWORD';
const RESET_CODE_KEY = 'APP_RESET_CODE';
const MIN_SECRET_LENGTH = 4;

const ENV_LOCAL_HEADER = [
  '# 本地打包安全配置（由 scripts/check-auth-config.js 自动维护）',
  '# 该文件已被 .gitignore 忽略，请勿手动提交到 Git 仓库',
];

function decodeEnvValue(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return '';

  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1);
    }
  }

  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('\'') &&
    trimmed.endsWith('\'')
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

function parseEnvContent(content) {
  const result = {};
  const lines = String(content || '').split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const line = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    result[key] = decodeEnvValue(line.slice(eqIndex + 1));
  }

  return result;
}

function formatEnvValue(value) {
  const normalized = String(value);
  if (/[\s"'#$\\]/.test(normalized)) {
    return JSON.stringify(normalized);
  }
  return normalized;
}

function readEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, values: {} };
  }
  const content = fs.readFileSync(filePath, 'utf8');
  return {
    exists: true,
    values: parseEnvContent(content),
  };
}

function resolveKey(key, envLocal, envFallback) {
  if (typeof process.env[key] === 'string' && process.env[key].trim() !== '') {
    return { value: process.env[key].trim(), source: 'process.env' };
  }
  if (typeof envLocal.values[key] === 'string' && envLocal.values[key].trim() !== '') {
    return { value: envLocal.values[key].trim(), source: ENV_LOCAL_FILENAME };
  }
  if (typeof envFallback.values[key] === 'string' && envFallback.values[key].trim() !== '') {
    return { value: envFallback.values[key].trim(), source: ENV_FALLBACK_FILENAME };
  }
  return { value: '', source: null };
}

function loadAuthConfig(projectRoot) {
  const envLocalPath = path.join(projectRoot, ENV_LOCAL_FILENAME);
  const envFallbackPath = path.join(projectRoot, ENV_FALLBACK_FILENAME);
  const envLocal = readEnvFile(envLocalPath);
  const envFallback = readEnvFile(envFallbackPath);

  const defaultPasswordEntry = resolveKey(DEFAULT_PASSWORD_KEY, envLocal, envFallback);
  const resetCodeEntry = resolveKey(RESET_CODE_KEY, envLocal, envFallback);

  return {
    defaultPassword: defaultPasswordEntry.value,
    resetCode: resetCodeEntry.value,
    sources: {
      defaultPassword: defaultPasswordEntry.source,
      resetCode: resetCodeEntry.source,
    },
    envLocalPath,
    envLocalExists: envLocal.exists,
  };
}

function validateSecretValue(label, value) {
  if (!value) {
    return `${label}未配置`;
  }
  if (/[\r\n]/.test(value)) {
    return `${label}不能包含换行符`;
  }
  if (value.length < MIN_SECRET_LENGTH) {
    return `${label}长度不能少于 ${MIN_SECRET_LENGTH} 位`;
  }
  return null;
}

function validateAuthConfig(config) {
  const missing = [];
  const errors = [];

  const defaultPasswordError = validateSecretValue('默认登录密码', config.defaultPassword);
  if (defaultPasswordError) {
    missing.push(DEFAULT_PASSWORD_KEY);
    errors.push(`${DEFAULT_PASSWORD_KEY}: ${defaultPasswordError}`);
  }

  const resetCodeError = validateSecretValue('密码恢复码', config.resetCode);
  if (resetCodeError) {
    missing.push(RESET_CODE_KEY);
    errors.push(`${RESET_CODE_KEY}: ${resetCodeError}`);
  }

  return {
    valid: errors.length === 0,
    missing,
    errors,
  };
}

function hashAuthSecret(secret) {
  if (!secret) return '';
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function writeEnvLocalConfig(projectRoot, updates) {
  const envLocalPath = path.join(projectRoot, ENV_LOCAL_FILENAME);
  const remainingKeys = new Set(Object.keys(updates));
  const outputLines = [];

  if (fs.existsSync(envLocalPath)) {
    const existingLines = fs.readFileSync(envLocalPath, 'utf8').split(/\r?\n/);
    while (existingLines.length > 0 && existingLines[existingLines.length - 1] === '') {
      existingLines.pop();
    }

    for (const line of existingLines) {
      const trimmed = line.trim();
      const normalized = trimmed.startsWith('export ')
        ? trimmed.slice('export '.length).trim()
        : trimmed;
      const eqIndex = normalized.indexOf('=');
      const key = eqIndex > 0 ? normalized.slice(0, eqIndex).trim() : '';

      if (key && remainingKeys.has(key)) {
        outputLines.push(`${key}=${formatEnvValue(updates[key])}`);
        remainingKeys.delete(key);
      } else {
        outputLines.push(line);
      }
    }
  } else {
    outputLines.push(...ENV_LOCAL_HEADER, '');
  }

  for (const key of remainingKeys) {
    outputLines.push(`${key}=${formatEnvValue(updates[key])}`);
  }

  fs.writeFileSync(envLocalPath, `${outputLines.join('\n')}\n`, 'utf8');
  return envLocalPath;
}

module.exports = {
  ENV_LOCAL_FILENAME,
  DEFAULT_PASSWORD_KEY,
  RESET_CODE_KEY,
  MIN_SECRET_LENGTH,
  parseEnvContent,
  formatEnvValue,
  loadAuthConfig,
  validateSecretValue,
  validateAuthConfig,
  hashAuthSecret,
  writeEnvLocalConfig,
};
