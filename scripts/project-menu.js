const readline = require('node:readline');
const { performance } = require('node:perf_hooks');
const { stripVTControlCharacters } = require('node:util');
const { version } = require('../package.json');
const { menu, runTask } = require('./project-tasks');

const tasks = menu.flatMap(item => item.items ?? [item]);
const menuCommand = 'npm run menu';

function printHelp() {
  console.log('班 · 项目任务  v' + version);
  console.log('  ' + menuCommand + '                  打开交互菜单');
  console.log('  ' + menuCommand + ' -- <任务名>      直接执行，例如 ' + menuCommand + ' -- test');
  console.log('  ' + menuCommand + ' -- --help        查看所有任务');
  console.log('\n开发与本地运行');
  for (const item of menu) {
    if (item.items) console.log('\n' + item.label);
    for (const task of item.items ?? [item]) {
      console.log('  ' + task.id.padEnd(23) + task.label);
    }
  }
}

function openMenu(input = process.stdin, output = process.stdout, execute = runTask) {
  const previousRaw = input.isRaw === true;
  const colors = !('NO_COLOR' in process.env) && output.hasColors?.();
  const style = (code, text) => colors ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text;
  const positions = new Map();
  let group = null;
  let selected = 0;
  let renderedLines = [];

  // Windows 下切换备用屏幕后再启动交互子进程可能断开 stdin。
  // 只回到菜单首行，保留上方的任务输出。窗口变宽或变窄后按当前列数计算折行。
  function menuStart() {
    const columns = output.columns || 80;
    let rows = 0;
    for (const line of renderedLines) {
      const width = stripVTControlCharacters(line).replace(/[\u3000-\u9fff\uff01-\uff60]/g, '  ').length;
      rows += Math.max(1, Math.ceil(width / columns));
    }
    return rows > 1 ? '\r\x1b[' + (rows - 1) + 'A' : '\r';
  }

  function render() {
    const items = group?.items ?? menu;
    const item = items[selected];
    const compact = output.columns < 56;
    const lines = [
      style('1;36', '  班 · 项目任务') + '  v' + version,
      '  ' + (group ? '主菜单 / ' + group.label : '主菜单'),
      '',
    ];
    const labels = items.map(entry => entry.label + (entry.items ? '  ›' : ''));
    labels.push(group ? '返回主菜单' : '退出');
    labels.forEach((label, index) => {
      const row = (index + 1) + '  ' + label;
      lines.push(index === selected ? style('1;36', '  ❯ ' + row) : '    ' + row);
    });

    let hint = group ? '返回主菜单' : '退出菜单';
    if (item?.items) hint = '进入分类 · ' + item.items.length + ' 个任务';
    else if (item) hint = item.id === 'dev' ? 'npm run dev' : menuCommand + ' -- ' + item.id;
    lines.push('', style('33', '  ' + hint), '');
    lines.push(compact ? '  ↑↓ / 数字定位   Enter 确认' : '  ↑↓ 或数字键定位    → 进入分类    Enter 确认');
    lines.push('  ← / Esc 返回       Q 退出');
    output.write(menuStart() + lines.join('\x1b[K\n') + '\x1b[J');
    renderedLines = lines;
  }

  function showMenu() {
    output.write('\x1b[?25l');
    output.on('resize', render);
    render();
  }

  function listen() {
    input.setRawMode(true);
    input.on('keypress', onKey);
    input.resume();
  }

  function release() {
    input.off('keypress', onKey);
    input.setRawMode(previousRaw);
    input.pause();
    if (renderedLines.length) {
      output.off('resize', render);
      output.write(menuStart() + '\x1b[J\x1b[?25h');
      renderedLines = [];
    }
  }

  function close() {
    process.off('exit', release);
    release();
  }

  function runSelected(task) {
    output.write('\n' + style('1;36', '▶ ' + task.label) + '\n');
    const start = performance.now();
    let status = 1;
    try {
      status = execute(task);
    } catch (error) {
      output.write((error instanceof Error ? error.message : String(error)) + '\n');
    }
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    const result = status === 0 ? style('32', '完成') : style('31', '失败，退出码 ' + status);
    output.write('\n' + task.label + ' · ' + result + ' · 用时 ' + seconds + ' 秒\n');
    output.write('Enter 返回菜单    Q 退出\n');
    listen();
  }

  function onKey(character, key) {
    const { name, ctrl } = key;
    if (name === 'q' || (ctrl && name === 'c')) {
      if (ctrl && name === 'c') process.exitCode = 130;
      close();
      return;
    }
    const confirm = name === 'return' || name === 'enter';
    const back = name === 'escape' || name === 'left' || name === 'backspace';
    if (!renderedLines.length) {
      if (confirm || back) showMenu();
      return;
    }

    const items = group?.items ?? menu;
    const item = items[selected];
    const count = items.length + 1;
    if (name === 'up' || name === 'down') {
      selected = (selected + (name === 'up' ? -1 : 1) + count) % count;
    } else if (/^[1-9]$/.test(character) && Number(character) <= count) {
      selected = Number(character) - 1;
    } else if (back || (confirm && !item)) {
      if (!group) {
        if (confirm || name === 'escape') close();
        return;
      }
      positions.set(group, selected);
      selected = menu.indexOf(group);
      group = null;
    } else if (item?.items && (confirm || name === 'right')) {
      group = item;
      selected = positions.get(group) ?? 0;
    } else if (confirm) {
      release();
      // 等终端完成暂停读取，避免抢走打包确认或密码输入。
      setImmediate(runSelected, item);
      return;
    } else {
      return;
    }
    render();
  }

  readline.emitKeypressEvents(input);
  process.once('exit', release);
  listen();
  showMenu();
}

function main(args) {
  if (args.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
    openMenu();
    return;
  }
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return printHelp();
  const task = tasks.find(item => item.id === args[0]);
  if (task && args.length === 1) {
    process.exitCode = runTask(task);
    return;
  }
  console.error(args.length === 0 ? '当前终端无法交互，请指定任务名。' : '请指定一个有效的任务名。');
  printHelp();
  process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { openMenu };
