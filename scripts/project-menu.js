const readline = require('node:readline');
const { menu, runTask } = require('./project-tasks');

function openMenu() {
  const { stdin, stdout } = process;
  let parentIndex = null;
  let selected = 0;
  let waitingForReturn = false;

  function currentItems() {
    return parentIndex === null ? menu : menu[parentIndex].items;
  }

  function render() {
    const title = parentIndex === null ? '排班管理' : menu[parentIndex].label;
    const items = currentItems().map(item => item.label + (item.items ? '  ›' : ''));
    items.push(parentIndex === null ? '退出' : '返回主菜单');
    readline.cursorTo(stdout, 0, 0);
    readline.clearScreenDown(stdout);
    console.log(title);
    console.log();
    items.forEach((label, index) => console.log(index === selected ? ' ❯' : '  ', label));
    console.log();
    console.log('↑ ↓ 选择    Enter 确认    Esc 返回    Q 退出');
  }

  function listen() {
    stdin.setRawMode(true);
    stdin.on('keypress', onKey);
    stdin.resume();
  }

  function releaseInput() {
    stdin.off('keypress', onKey);
    stdin.setRawMode(false);
    stdin.pause();
  }

  function execute(task) {
    console.log(task.label);
    const status = runTask(task);
    console.log(status === 0 ? '任务完成。' : '任务已停止，退出码 ' + status + '。');
    console.log('按 Enter 返回菜单，按 Q 退出。');
    waitingForReturn = true;
    listen();
  }

  function onKey(character, key) {
    if (character === 'q' || character === 'Q' || (key.ctrl && key.name === 'c')) {
      releaseInput();
      process.exitCode = key.ctrl ? 130 : 0;
      return;
    }
    const confirm = key.name === 'return' || key.name === 'enter';
    const items = currentItems();
    if (waitingForReturn) {
      if (!confirm && key.name !== 'escape') return;
      waitingForReturn = false;
    } else if (key.name === 'up' || key.name === 'down') {
      const count = items.length + 1;
      const direction = key.name === 'up' ? -1 : 1;
      selected = (selected + direction + count) % count;
    } else if (key.name === 'escape' || (confirm && selected === items.length)) {
      if (parentIndex === null) return releaseInput();
      selected = parentIndex;
      parentIndex = null;
    } else if (confirm) {
      const item = items[selected];
      if (!item.items) {
        releaseInput();
        // 让终端先完成暂停读取，再把输入交给需要确认的子进程。
        setImmediate(execute, item);
        return;
      }
      parentIndex = selected;
      selected = 0;
    } else {
      return;
    }
    render();
  }

  readline.emitKeypressEvents(stdin);
  listen();
  render();
}

const args = process.argv.slice(2);
if (args.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
  openMenu();
} else {
  const tasks = menu.flatMap(item => item.items ?? [item]);
  const task = tasks.find(item => item.id === args[0]);
  if (task && args.length === 1) {
    process.exitCode = runTask(task);
  } else {
    console.log('在终端运行 npm start 打开菜单，或用 npm start -- <任务名> 直接执行。');
    for (const item of tasks) console.log(item.id.padEnd(24), item.label);
    if (args.length !== 1 || args[0] !== '--help') process.exitCode = 1;
  }
}
