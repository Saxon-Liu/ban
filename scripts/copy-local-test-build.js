const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const packageJson = require(path.join(projectRoot, 'package.json'));
const version = String(packageJson.version);
const source = path.resolve(projectRoot, 'release', version, 'win-unpacked');
const localTestRoot = path.resolve(projectRoot, '..', 'ban-test');

function assertOutsideProject(target) {
  const relative = path.relative(projectRoot, target);
  if (!relative.startsWith('..' + path.sep)) {
    throw new Error('本地测试副本必须放在项目目录外。');
  }
}

function createBuildFolderName(date) {
  const parts = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
    String(date.getHours()).padStart(2, '0'),
    String(date.getMinutes()).padStart(2, '0'),
    String(date.getSeconds()).padStart(2, '0'),
  ];
  return parts.slice(0, 3).join('') + '-' + parts.slice(3).join('');
}

function main() {
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
    throw new Error('未找到打包目录 ' + source + '。请先完成桌面目录打包。');
  }

  const buildFolder = createBuildFolderName(new Date());
  const destination = path.resolve(localTestRoot, version, buildFolder, 'win-unpacked');
  assertOutsideProject(destination);

  if (fs.existsSync(destination)) {
    throw new Error('目标目录已存在，本次复制已停止：' + destination);
  }

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, errorOnExist: true, force: false });

  const executable = fs.readdirSync(destination).find((name) => name.toLowerCase().endsWith('.exe'));
  if (!executable) throw new Error('复制目录中未找到 Windows 启动程序。');

  const executablePath = path.join(destination, executable);
  const profile = path.join(destination, 'local-test-profile');
  const launcher = path.join(destination, '启动本地测试.cmd');
  const launcherContent = '@echo off\r\nchcp 65001 >nul\r\nsetlocal\r\nstart "" "%~dp0' + executable + '" "--user-data-dir=%~dp0local-test-profile"\r\n';
  fs.writeFileSync(launcher, launcherContent, 'utf8');

  const application = spawn(executablePath, ['--user-data-dir=' + profile], {
    cwd: destination,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  application.once('error', (error) => {
    process.stderr.write('启动本地测试副本失败：' + error.message + '\n');
    process.exitCode = 1;
  });
  application.unref();

  process.stdout.write('本地测试副本已复制到 ' + destination + '\n');
  process.stdout.write('已使用独立数据目录启动 ' + executablePath + '\n');
  process.stdout.write('以后可运行 ' + launcher + ' 打开此测试副本。\n');
}

try {
  main();
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
}
