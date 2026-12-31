const { spawnSync } = require('node:child_process');
const path = require('node:path');

// 直接用 Node 执行依赖声明的 CLI，避免 Windows 的 .cmd 转义和嵌套 npm 进程。
function cli(packageName, command = packageName) {
  const manifest = require.resolve(packageName + '/package.json');
  const { bin } = require(manifest);
  return path.resolve(path.dirname(manifest), bin[command]);
}

const vite = cli('vite');
const vitest = cli('vitest');
const builder = cli('electron-builder');
const lint = [cli('eslint'), '.', '--ext', '.ts,.js,.vue'];
const checkVue = [cli('vue-tsc'), '--noEmit'];
const checkElectron = [cli('typescript', 'tsc'), '-p', 'tsconfig.electron.json', '--noEmit'];
const checks = [lint, checkVue, checkElectron];
const auth = ['scripts/check-auth-config.js'];
const clean = ['scripts/clean-release.js'];
const holidays = ['scripts/update-builtin-holidays.js'];
const strictHolidays = [...holidays, '--strict'];
const desktop = [...checks, [vite, 'build', '--mode', 'electron']];

function packageSteps(...targets) {
  return [
    auth,
    clean,
    process.env.GITHUB_ACTIONS === 'true' ? strictHolidays : holidays,
    ...desktop,
    [builder, '--config', 'electron-builder.yml', ...targets, '--publish', 'never'],
  ];
}

const unpacked = packageSteps('--dir');
const menu = [
  { id: 'dev', label: '启动开发模式', steps: [[vite, '--mode', 'electron']] },
  {
    id: 'package:local', label: '打包并启动本地测试副本',
    steps: [...unpacked, ['scripts/copy-local-test-build.js']],
  },
  {
    label: '测试',
    items: [
      { id: 'test', label: '全部测试', steps: [[vitest, 'run']] },
      { id: 'test:unit', label: '单元测试', steps: [[vitest, 'run', 'tests/unit']] },
      { id: 'test:functional', label: '功能测试', steps: [[vitest, 'run', 'tests/functional']] },
    ],
  },
  {
    label: '代码检查',
    items: [
      { id: 'check', label: '全部检查', steps: checks },
      { id: 'lint', label: 'ESLint 检查', steps: [lint] },
      { id: 'lint:fix', label: 'ESLint 自动修复', steps: [[...lint, '--fix']] },
      { id: 'type-check', label: 'Vue 类型检查', steps: [checkVue] },
      { id: 'type-check:electron', label: 'Electron 类型检查', steps: [checkElectron] },
    ],
  },
  {
    label: '构建与打包',
    items: [
      { id: 'build:desktop', label: '构建桌面程序', steps: [auth, ...desktop] },
      { id: 'pack:dir', label: '生成未压缩目录', steps: unpacked },
      { id: 'build:portable', label: '便携版 EXE', steps: packageSteps('--win', 'portable') },
      { id: 'build:setup', label: '安装版 EXE', steps: packageSteps('--win', 'nsis') },
      { id: 'build:green', label: '绿色版 ZIP', steps: packageSteps('--win', 'zip') },
      { id: 'build:all', label: '全部发布包', steps: packageSteps('--win', 'portable', 'nsis', 'zip') },
    ],
  },
  {
    label: '维护',
    items: [
      { id: 'check:auth-config', label: '检查打包密码和恢复码', steps: [auth] },
      { id: 'holidays:update', label: '更新内置节假日', steps: [holidays] },
      { id: 'holidays:update:strict', label: '严格更新内置节假日', steps: [strictHolidays] },
      { id: 'clean:release', label: '清理当前版本打包目录', steps: [clean] },
    ],
  },
];

function runTask(task) {
  for (const [index, args] of task.steps.entries()) {
    const command = args[0] === builder ? 'electron-builder' : path.basename(args[0], '.js');
    const progress = task.steps.length > 1 ? `[${index + 1}/${task.steps.length}]` : '运行';
    console.log(progress, command, ...args.slice(1));
    const result = spawnSync(process.execPath, args, {
      cwd: path.resolve(__dirname, '..'),
      stdio: 'inherit',
    });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) return result.status ?? (result.signal === 'SIGINT' ? 130 : 1);
  }
  return 0;
}

module.exports = { menu, runTask };
