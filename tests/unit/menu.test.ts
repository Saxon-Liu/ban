import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, vi } from 'vitest';
import { scripts } from '../../package.json';
import { loadAuthConfig, validateAuthConfig } from '../../scripts/auth-config-loader';

const load = createRequire(import.meta.url);
const { openMenu } = load('../../scripts/project-menu.js');
const { runTask } = load('../../scripts/project-tasks.js');

// Windows 启动子进程可能超过 Vitest 默认的 5 秒，先让子进程报告自身的超时。
const cliTimeout = 10000;
const cliTestTimeout = cliTimeout + 5000;

function cli(...args: string[]) {
  const result = spawnSync(process.execPath, ['scripts/project-menu.js', ...args], {
    encoding: 'utf8', timeout: cliTimeout,
  });
  if (result.error) throw result.error;
  return result;
}

test('menu 打开项目任务，dev 独立启动开发环境，帮助按分类显示直接命令', () => {
  expect(scripts).toEqual({ menu: 'node scripts/project-menu.js', dev: 'vite --mode electron' });
  const help = cli('--help');
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('npm run menu -- test');
  expect(help.stdout).toMatch(/测试[\s\S]*test:unit[\s\S]*代码检查[\s\S]*build:all[\s\S]*维护/);
}, cliTestTimeout);

test('打包仅要求恢复码，忽略旧环境中的默认登录密码', () => {
  const resetCode = crypto.randomUUID();
  expect(validateAuthConfig({ resetCode }).valid).toBe(true);
  expect(validateAuthConfig({ resetCode: '' }).missing).toEqual(['APP_RESET_CODE']);
  vi.stubEnv('APP_DEFAULT_PASSWORD', crypto.randomUUID());
  vi.stubEnv('APP_RESET_CODE', resetCode);
  try {
    const config = loadAuthConfig('tests/fixtures');
    expect(config).not.toHaveProperty('defaultPassword');
    expect(config.resetCode).toBe(resetCode);
    expect(validateAuthConfig(config).valid).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each([{ args: [] }, { args: ['unknown'] }, { args: ['test', 'extra'] }])(
  '无交互终端或参数错误时显示用法，不启动任务 $args', ({ args }) => {
    const result = cli(...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(args.length ? '任务名' : '无法交互');
    expect(result.stdout).toContain('npm run menu');
  }, cliTestTimeout,
);

test('多个步骤在首个失败处停止，保留子进程退出码', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const steps = [['-e', 'process.exit(7)'], ['-e', 'process.exit(0)']];
    expect(runTask({ steps })).toBe(7);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toBe('[1/2]');
  } finally {
    log.mockRestore();
  }
}, cliTestTimeout);

test.each([0, 7])('交互任务退出码 %i，交还输入，返回时记住分类和位置', async (status) => {
  const input = Object.assign(new PassThrough(), { setRawMode: vi.fn() });
  const output = new PassThrough();
  let screen = '';
  output.on('data', chunk => { screen += stripVTControlCharacters(chunk.toString()); });
  const execute = vi.fn(() => status);
  const key = (name: string, character = '') => {
    screen = '';
    input.emit('keypress', character, { name });
  };
  openMenu(input, output, execute);
  try {
    expect(screen).toContain('npm run dev');
    key('up');
    expect(screen).toContain('退出菜单');
    key('down');
    expect(screen).toContain('npm run dev');
    key('3', '3');
    key('right');
    key('2', '2');
    expect(screen).toContain('npm run menu -- test:unit');
    key('left');
    expect(screen).toContain('❯ 3  测试');
    key('return');
    expect(screen).toContain('❯ 2  单元测试');
    expect(execute).not.toHaveBeenCalled();
    key('return');
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(input.listenerCount('keypress')).toBe(0);
    await setImmediate();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ id: 'test:unit' }));
    expect(screen).toContain(status ? '退出码 7' : '完成');
    expect(screen).toContain('用时');
    key('return');
    expect(screen).toContain('❯ 2  单元测试');
    key('escape');
    expect(screen).toContain('❯ 3  测试');
  } finally {
    key('q', 'q');
  }
  expect(input.setRawMode).toHaveBeenLastCalledWith(false);
  expect(input.listenerCount('keypress')).toBe(0);
  expect(output.listenerCount('resize')).toBe(0);
});

test('连续执行任务时每次只执行一次，退出后恢复终端', async () => {
  const input = Object.assign(new PassThrough(), { isRaw: true, setRawMode: vi.fn() });
  const output = new PassThrough();
  let terminal = '';
  output.on('data', chunk => { terminal += chunk.toString(); });
  const execute = vi.fn(() => 0);
  const exitListeners = process.listenerCount('exit');
  openMenu(input, output, execute);
  try {
    // 通过 readline 解码真实按键，定位到测试分类中的第二项。
    input.write('3\x1b[C2');
    expect(terminal).toContain('npm run menu -- test:unit');
    expect(execute).not.toHaveBeenCalled();
    for (let count = 1; count <= 2; count++) {
      input.write('\r');
      expect(input.isPaused()).toBe(true);
      expect(output.listenerCount('resize')).toBe(0);
      await setImmediate();
      expect(execute).toHaveBeenCalledTimes(count);
      expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'test:unit' }));
      input.write('\r');
      expect(output.listenerCount('resize')).toBe(1);
    }
  } finally {
    input.write('Q');
  }
  expect(input.setRawMode).toHaveBeenLastCalledWith(true);
  expect(terminal).not.toContain('\x1b[?1049h');
  expect(terminal).not.toContain('\x1b[H');
  expect(terminal.endsWith('\x1b[?25h')).toBe(true);
  expect(process.listenerCount('exit')).toBe(exitListeners);
  expect(input.listenerCount('keypress')).toBe(0);
  expect(output.listenerCount('resize')).toBe(0);
});
