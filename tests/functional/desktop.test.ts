import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, rmdir } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import { build, createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { hashAuthSecret } from '../../scripts/auth-config-loader';

let workspace: string;
let server: ViteDevServer;
let desktop: ElectronApplication;
let page: Page;
const loginPassword = randomUUID();
const recoveryCode = randomUUID();

async function getAvailablePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      probe.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolvePort(port);
      });
    });
  });
}

beforeAll(async () => {
  await mkdir('.vite', { recursive: true });
  workspace = await mkdtemp(resolve('.vite/desktop-'));
  // 模拟旧打包环境，残留的默认密码配置也不能跳过本机首次设置。
  await build({
    configFile: false,
    logLevel: 'error',
    define: {
      __APP_DEFAULT_PASSWORD_HASH__: JSON.stringify(hashAuthSecret(randomUUID())),
      __APP_RESET_CODE_HASH__: JSON.stringify(hashAuthSecret(recoveryCode)),
    },
    build: {
      ssr: true,
      outDir: workspace,
      rollupOptions: {
        input: { main: 'electron/main.ts', preload: 'electron/preload.ts' },
        external: ['electron', 'sql.js'],
        output: { format: 'cjs', entryFileNames: '[name].js' },
      },
    },
  });
  const port = await getAvailablePort();
  server = await createServer({
    mode: 'development',
    logLevel: 'error',
    optimizeDeps: { include: ['exceljs'] },
    server: {
      host: '127.0.0.1',
      port,
      hmr: false,
      watch: { ignored: ['**/.vite/**'] },
    },
  });
  await server.listen();
  const profile = resolve(workspace, 'profile');
  desktop = await _electron.launch({
    args: ['--user-data-dir=' + profile, resolve(workspace, 'main.js')],
    env: { ...process.env, VITE_DEV_SERVER_URL: server.resolvedUrls!.local[0], ELECTRON_OPEN_DEVTOOLS: '0' },
  });
  expect(await desktop.evaluate(({ app }) => app.getPath('userData'))).toBe(profile);
  page = await desktop.firstWindow();
  page.setDefaultTimeout(12000);
  await page.getByText('首次使用，请创建登录密码（至少 4 位）').waitFor();
  await page.getByPlaceholder('请创建登录密码').fill(loginPassword);
  await page.getByPlaceholder('请再次输入登录密码').fill(loginPassword);
  await page.getByRole('button', { name: '创建并进入' }).click();
  await page.locator('.aside-expand-btn').click();
  await page.getByText('基础配置', { exact: true }).click();
  await page.getByText('新增人员', { exact: true }).waitFor();
}, 60000);

beforeEach(async () => {
  await page.evaluate(() => window.electronAPI!.invokeAppAction('config.import',
    { people: [], shifts: [] }, { replaceAllBeforeImport: true, importArchivedPeople: true },
  ));
  await page.goto(server.resolvedUrls!.local[0] + '#/dashboard');
  // 哈希变化早于异步路由守卫完成。等上一个排班页卸载后再设置测试月份。
  await page.locator('.dashboard-page').waitFor();
}, 15000);

afterAll(async () => {
  await desktop?.close();
  await server?.close();
  if (workspace) await rm(workspace, { recursive: true, force: true, maxRetries: 4 });
}, 20000);

test('编辑人员姓名和月休，刷新后保留修改', async () => {
  await page.evaluate(() => window.electronAPI!.invokeAppAction('people.create', {
    name: '测试甲', color: '#123456', baseRestDays: 8,
  }));
  await page.reload();
  const dialog = page.getByRole('dialog');
  const table = page.locator('#people-table');
  await table.getByRole('row').filter({ hasText: '测试甲' }).getByText('编辑').click();
  await dialog.getByPlaceholder('请输入姓名').fill('测试乙');
  await dialog.getByRole('spinbutton').fill('0');
  await dialog.getByText('确定').click();
  await table.getByText('测试乙').waitFor();
  await page.reload();
  await table.getByText('测试乙').waitFor();
  expect(await table.getByRole('row').filter({ hasText: '测试乙' }).innerText()).toContain('已休满');
  expect(await table.getByText('测试甲').count()).toBe(0);
}, 30000);

test('编辑后新增人员使用空白表单', async () => {
  await page.evaluate(() => window.electronAPI!.invokeAppAction('people.create', {
    name: '已有人员', color: '#abcdef', baseRestDays: 3,
  }));
  await page.reload();
  const table = page.locator('#people-table');
  const dialog = page.getByRole('dialog');
  await table.getByRole('row').filter({ hasText: '已有人员' }).getByText('编辑').click();
  await dialog.getByText('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '新增人员' }).click();
  const name = dialog.getByPlaceholder('请输入姓名');
  expect(await name.inputValue()).toBe('');
  expect(await dialog.getByRole('spinbutton').inputValue()).toBe('8');
  await name.fill('    ');
  await dialog.getByText('确定').click();
  await dialog.getByText('请输入姓名').waitFor();
  expect(await page.getByText('保存失败').count()).toBe(0);
  await name.fill(' 已有人员 ');
  await dialog.getByText('确定').click();
  await page.getByText('人员姓名已存在').waitFor();
  await name.fill(' 测试丙 ');
  await dialog.getByText('确定').click();
  await table.getByText('测试丙').waitFor();
}, 30000);

test('导入的长姓名重名人员可分别修改月休', async () => {
  const { Workbook } = await import('exceljs');
  const name = '测试同名人员名字超过十个字';
  await page.evaluate((name) => window.electronAPI!.invokeAppAction('people.create', {
    name, color: '#abcdef', baseRestDays: 1,
  }), name);
  await page.reload();
  const rows = page.locator('#people-table').getByRole('row').filter({ hasText: '测试同名人员' });
  await rows.first().waitFor();
  const book = new Workbook();
  const sheet = book.addWorksheet('人员列表');
  sheet.addRow(['姓名', '颜色', '基础月休天数']);
  sheet.addRow([name, '#123456', 2]);
  sheet.addRow([name, '#123456', 4]);
  await page.locator('.people-page input[type=file]').setInputFiles({
    name: '人员.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(await book.xlsx.writeBuffer()),
  });
  await page.getByRole('button', { name: '继续导入重名' }).click();
  await page.getByText(/新增 1 条.*文件内重复 1 条/).waitFor();
  await expect.poll(() => rows.allInnerTexts()).toEqual([
    expect.stringContaining('剩余休息1天'), expect.stringContaining('剩余休息2天'),
  ]);
  await rows.first().getByText('编辑').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('spinbutton').fill('31');
  await dialog.getByText('确定').click();
  await rows.first().getByText('剩余休息31天').waitFor();
  expect(await rows.nth(1).innerText()).toContain('剩余休息2天');
}, 30000);

test('真实写入失败时保留输入，恢复磁盘后可在原对话框重试', async () => {
  await page.reload();
  await page.getByRole('button', { name: '新增人员' }).click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByPlaceholder('请输入姓名');
  await name.fill('待重试');
  const blocked = resolve(workspace, 'profile/data/ban.sqlite.tmp');
  await mkdir(blocked);
  try {
    await dialog.getByText('确定').click();
    await page.getByText('保存失败').waitFor();
    expect(await name.inputValue()).toBe('待重试');
  } finally {
    await rmdir(blocked);
  }
  await dialog.getByText('确定').click();
  await page.locator('#people-table').getByText('待重试').waitFor();
}, 30000);

test('编辑额外休息天数后，人员列表同步显示最新的剩余月休', async () => {
  const currentMonth = await page.evaluate(async () => {
    await window.electronAPI!.invokeAppAction('people.create', {
      name: '测试补休', color: '#abcdef', baseRestDays: 8,
    });
    return new Date().getMonth() + 1;
  });
  await page.reload();
  const row = page.locator('#people-table').getByRole('row').filter({ hasText: '测试补休' });
  await row.getByText('剩余休息8天').waitFor();
  await page.getByRole('tab', { name: '补休管理' }).click();
  const days = page.locator('.extra-rest-page').getByRole('spinbutton').nth(currentMonth - 1);
  await days.fill('2');
  await days.press('Tab');
  await page.getByText(currentMonth + '月配置已更新').waitFor();
  await page.getByRole('tab', { name: '人员管理' }).click();
  await row.getByText('剩余休息10天').waitFor();
}, 30000);

test('班次新增、改名与重复校验', async () => {
  await page.reload();
  await page.getByRole('tab', { name: '班次管理' }).click();
  await page.getByText('新增班次', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByPlaceholder('请输入班次名称');
  await name.fill('夜班');
  await dialog.getByText('确定').click();
  await dialog.waitFor({ state: 'hidden' });
  const table = page.locator('#shifts-table');
  await table.getByRole('row').filter({ hasText: '夜班' }).getByText('编辑').click();
  await name.fill(' 早班 ');
  await dialog.getByText('确定').click();
  await page.getByText('班次名称已存在').waitFor();
  await name.fill('晚班');
  await dialog.getByText('确定').click();
  await table.getByText('晚班').waitFor();
  expect(await table.getByText('夜班').count()).toBe(0);
}, 30000);

test('配置合并与本地排班冲突时显示原因，原人员和排班仍可读取', async () => {
  const backup = await page.evaluate(async () => {
    const api = window.electronAPI!;
    const person = await api.invokeAppAction<{ id: string }>('people.create', {
      name: '配置测试', color: '#abcdef', baseRestDays: 8,
    });
    await api.invokeAppAction('schedule.assignShift', {
      personId: person.id, shiftId: 'shift-default-morning', date: '2028-02-29',
    });
    return {
      data: {
        people: [{ id: person.id, name: '错误修改' }],
        shifts: [{ id: 'shift-default-rest', name: '休', isRest: true }],
        schedules: [{ id: 'conflict', personId: person.id, shiftId: 'shift-default-rest', date: '2028-02-29' }],
      },
    };
  });
  await page.reload();
  await page.getByRole('tab', { name: '配置管理' }).click();
  await page.locator('.config-management-page input[type=file]').first().setInputFiles({
    name: '冲突.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)),
  });
  await page.locator('.el-message-box').getByText('确定').click();
  await page.getByText(/导入配置失败.*不能重复安排/).waitFor();
  const data = await page.evaluate(async () => {
    const api = window.electronAPI!;
    return [await api.invokeAppAction('people.getAll'), await api.invokeAppAction('schedules.getAll')];
  });
  expect(data).toMatchObject([[{ name: '配置测试' }], [{ shiftId: 'shift-default-morning' }]]);
}, 30000);

async function confirmHistory(name: '撤销' | '重做') {
  const dialog = page.locator('.el-message-box');
  await dialog.getByRole('button', { name: `确认${name}`, exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('body.el-popup-parent--hidden').waitFor({ state: 'detached' });
}

test('拖入人员并整格移动，切月返回后首次撤销确认，连续撤销重做按编辑顺序执行', async () => {
  await page.evaluate(() => window.electronAPI!.invokeAppAction('people.create', {
    name: '测试拖拽', color: '#abcdef', baseRestDays: 8,
  }));
  await page.getByRole('menuitem', { name: '排班管理' }).click();
  const person = page.locator('.person-tag').filter({ hasText: '测试拖拽' });
  const cells = page.locator('.el-table__row .schedule-cell[data-date][data-shift-id="shift-default-morning"]');
  await person.waitFor();
  await page.locator('.schedule-container .el-loading-mask').waitFor({ state: 'hidden' });
  await cells.first().hover({ trial: true });
  await person.dragTo(cells.first());
  await cells.first().locator('.schedule-tag').getByText('测试拖拽').waitFor();
  await cells.first().locator('.cell-handle').dragTo(cells.nth(1));
  await cells.nth(1).locator('.schedule-tag').getByText('测试拖拽').waitFor();
  await page.reload();
  await cells.nth(1).locator('.schedule-tag').getByText('测试拖拽').waitFor();
  expect(await cells.first().locator('.schedule-tag').count()).toBe(0);
  const undo = page.getByRole('button', { name: '撤销', exact: true });
  await undo.hover();
  const hint = page.locator('.undo-hint:visible');
  await hint.getByText('撤销整格移动').waitFor();
  await hint.getByText('每月保留最近 20 步 · Ctrl + Z').waitFor();
  expect(await hint.innerText()).toMatch(/将把测试拖拽从 [0-9]+月2日的早班调回 [0-9]+月1日的早班/);
  await page.getByRole('button', { name: '下一月' }).click();
  await expect.poll(() => undo.isDisabled()).toBe(true);
  await page.getByRole('button', { name: '上一月' }).click();
  await undo.click();
  await page.locator('.el-message-box').getByText(/确认撤销 .*年.*月 的整格移动/).waitFor();
  await confirmHistory('撤销');
  await cells.first().locator('.schedule-tag').getByText('测试拖拽').waitFor();
  expect(await cells.nth(1).locator('.schedule-tag').count()).toBe(0);
  const redo = page.getByRole('button', { name: '重做', exact: true });
  await expect.poll(() => redo.getAttribute('aria-description')).toMatch(/从 .*月1日的早班调到 .*月2日的早班/);
  await undo.click();
  await cells.first().locator('.schedule-tag').waitFor({ state: 'hidden' });
  await expect.poll(() => undo.isDisabled()).toBe(true);
  // 提示仍在显示时就应能操作工具栏，避免 click 自动重试掩盖短暂的遮挡。
  const notice = page.getByRole('alert').filter({ hasText: /已移除测试拖拽 .*月1日的早班/ });
  const toolbarBottom = await page.locator('.header-actions').evaluate(el => el.getBoundingClientRect().bottom);
  expect(await notice.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThan(toolbarBottom);
  await redo.click();
  await cells.first().locator('.schedule-tag').getByText('测试拖拽').waitFor();
  await redo.click();
  await cells.nth(1).locator('.schedule-tag').getByText('测试拖拽').waitFor();
  await expect.poll(() => redo.isDisabled()).toBe(true);
}, 45000);

async function seedPersonCalendar() {
  await page.evaluate(async () => {
    const api = window.electronAPI!;
    const { id } = await api.invokeAppAction<{ id: string }>('people.create', {
      name: '日历测试', color: '#123456', baseRestDays: 8,
    });
    localStorage.setItem('person_calendar_selected_ids', JSON.stringify([id]));
    localStorage.setItem('schedule_last_viewed_month', '2028-02');
    await api.invokeAppAction('schedule.assignShift', {
      personId: id, date: '2028-02-10', shiftId: 'shift-default-morning',
    });
  });
}

async function openPersonCalendar() {
  await page.getByRole('menuitem', { name: '排班管理' }).click();
  await page.getByText('按人员', { exact: true }).click();
  await page.locator('.calendar-card .shift-tag').first().waitFor();
  return page.getByRole('button', { name: '撤销', exact: true });
}

test('Ctrl+Z 和 Ctrl+Y 保留文字编辑，弹窗中忽略，首次操作确认后直接重做', async () => {
  await seedPersonCalendar();
  await page.getByRole('menuitem', { name: '排班管理' }).click();
  const undo = page.getByRole('button', { name: '撤销', exact: true });
  const tag = page.locator('.el-table__row .schedule-tag').getByText('日历测试');
  await tag.waitFor();
  await expect.poll(() => undo.isEnabled()).toBe(true);
  const search = page.locator('.people-search-input input');
  await search.press('x');
  expect(await search.inputValue()).toBe('x');
  await search.press('Control+z');
  await expect.poll(() => search.inputValue()).toBe('');
  await page.getByText('查看明细', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('body.el-popup-parent--hidden').waitFor({ state: 'detached' });
  await page.keyboard.press('Control+Shift+z');
  // Chromium 原生重做会将焦点移回搜索框。
  await page.locator('.schedule-audit-title').click();
  expect(await undo.isEnabled()).toBe(true);
  expect(await tag.isVisible()).toBe(true);
  await page.keyboard.press('Control+z');
  await page.locator('.el-message-box').getByText(/确认撤销 2028年2月 的新增排班/).waitFor();
  await confirmHistory('撤销');
  await tag.waitFor({ state: 'hidden' });
  await expect.poll(() => undo.isDisabled()).toBe(true);
  expect(await page.evaluate(() => window.electronAPI!.invokeAppAction('schedules.getAll'))).toEqual([]);
  const redo = page.getByRole('button', { name: '重做', exact: true });
  await expect.poll(() => redo.isEnabled()).toBe(true);
  await search.fill('');
  await search.press('x');
  await search.press('Control+z');
  await expect.poll(() => search.inputValue()).toBe('');
  await search.press('Control+y');
  await expect.poll(() => search.inputValue()).toBe('x');
  expect(await redo.isEnabled()).toBe(true);
  await page.locator('.schedule-audit-title').click();
  await page.keyboard.press('Control+y');
  await tag.waitFor();
  await expect.poll(() => redo.isDisabled()).toBe(true);
}, 30000);

test('撤销记录读取失败可重试，撤销后刷新失败时重新加载只读取已恢复的数据', async () => {
  // 先清掉上一用例重做时留下的同名成功提示，避免误判本次刷新结果。
  await page.reload();
  await seedPersonCalendar();
  const undo = await openPersonCalendar();
  await expect.poll(() => undo.isEnabled()).toBe(true);
  // 仅让渲染层的指定读取失败一次，写入和撤销仍走真实 SQLite。
  const api = await page.evaluateHandle<typeof import('@/api')>("import('/src/api/index.ts')");
  await api.evaluate(({ scheduleService, repositories }) => {
    const getUndo = scheduleService.getUndo;
    scheduleService.getUndo = async () => {
      scheduleService.getUndo = getUndo;
      throw new Error('模拟撤销记录读取失败');
    };
    const getByMonth = repositories.schedules.getByMonth;
    repositories.schedules.getByMonth = async () => {
      repositories.schedules.getByMonth = getByMonth;
      throw new Error('模拟排班刷新失败');
    };
  });
  await api.dispose();
  const tag = page.locator('.calendar-card .shift-tag');
  await tag.locator('.el-tag__close').click();
  await page.getByRole('button', { name: '重试读取排班历史' }).click();
  await expect.poll(() => undo.getAttribute('aria-description')).toBe('将恢复日历测试 2月10日的早班');
  await undo.click();
  await page.getByText('撤销已完成，页面刷新失败').waitFor();
  await page.locator('.person-calendar-view').waitFor({ state: 'hidden' });
  expect(await page.getByText('已恢复日历测试 2月10日的早班').count()).toBe(0);
  expect(await page.evaluate(() => window.electronAPI!.invokeAppAction('schedule.getRedo', '2028-02')))
    .toMatchObject({ label: '删除排班' });
  expect(await undo.isDisabled()).toBe(true);
  await page.getByRole('button', { name: '重新加载' }).click();
  await tag.getByText('早班').waitFor();
  await expect.poll(() => undo.getAttribute('aria-description')).toBe('将移除日历测试 2月10日的早班');
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await tag.waitFor({ state: 'hidden' });
}, 30000);

test('同名班次整格移动后，人员日历的快捷键确认显示两个班次编号和完整人员名单', async () => {
  const names = ['小甲', '小乙', '小丙', '小丁', '小戊'];
  await page.evaluate(async (names) => {
    const api = window.electronAPI!;
    const people = names.map((name, index) => ({ id: `person-${index}`, name }));
    const shifts = ['morning-001', 'morning-002'].map(id => ({ id, name: '早班' }));
    const date = '2028-02-10';
    const schedules = people.map(({ id }, index) => ({
      id: `row-${index}`, personId: id, shiftId: shifts[0].id, date, order: index + 1,
    }));
    await api.invokeAppAction('config.import', { people, shifts, schedules }, {
      replaceAllBeforeImport: true, importArchivedPeople: true,
    });
    localStorage.setItem('person_calendar_selected_ids', JSON.stringify([people[0].id]));
    localStorage.setItem('schedule_last_viewed_month', '2028-02');
    await api.invokeAppAction('schedule.transferCell', {
      sourceDate: date, sourceShiftId: shifts[0].id, targetDate: date, targetShiftId: shifts[1].id,
      month: '2028-02', schedules, mode: 'move',
    });
  }, names);
  const undo = await openPersonCalendar();
  await expect.poll(() => undo.isEnabled()).toBe(true);
  expect(await undo.getAttribute('aria-description')).toContain('从 2月10日的早班 (002)调回 2月10日的早班 (001)');
  await page.keyboard.press('Control+z');
  const dialog = page.locator('.el-message-box');
  await dialog.getByText(/涉及人员：/).waitFor();
  const message = await dialog.innerText();
  for (const name of names) expect(message).toContain(name);
  await page.keyboard.press('Control+z');
  await dialog.getByRole('button', { name: '确认撤销' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.calendar-card .shift-tag').getByText('早班 (001)').waitFor();
  await expect.poll(() => undo.isDisabled()).toBe(true);
}, 30000);

test('撤销涉及未显示的人员时提示具体排班，取消保留记录，确认只撤销目标排班', async () => {
  await seedPersonCalendar();
  await page.evaluate(async () => {
    const api = window.electronAPI!;
    const { id } = await api.invokeAppAction<{ id: string }>('people.create', {
      name: '小陈', color: '#abcdef', baseRestDays: 8,
    });
    await api.invokeAppAction('schedule.assignShift', {
      personId: id, date: '2028-02-11', shiftId: 'shift-default-morning',
    });
  });
  const undo = await openPersonCalendar();
  const dialog = page.locator('.el-message-box');
  const dates = () => page.evaluate(async () => {
    const rows = await window.electronAPI!.invokeAppAction<{ date: string }[]>('schedules.getAll');
    return rows.map(row => row.date).sort();
  });
  await undo.focus();
  await page.locator('.undo-hint').getByText('将移除小陈 2月11日的早班').waitFor();
  await undo.press('Enter');
  await dialog.getByText(/当前日历未显示.*小陈 2月11日的早班/).waitFor();
  await dialog.getByText('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  expect(await dates()).toEqual(['2028-02-10', '2028-02-11']);
  await undo.click();
  await dialog.getByRole('button', { name: '确认撤销' }).click();
  await page.getByText('已移除小陈 2月11日的早班').waitFor();
  expect(await dates()).toEqual(['2028-02-10']);
  await expect.poll(() => undo.getAttribute('aria-description')).toBe('将移除日历测试 2月10日的早班');
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await dialog.getByText(/当前日历未显示.*恢复小陈 2月11日的早班/).waitFor();
  await confirmHistory('重做');
  expect(await dates()).toEqual(['2028-02-10', '2028-02-11']);
}, 30000);

test('人员日历清空前显示条数，空日历直接提示，取消和空操作都保留撤销和重做', async () => {
  await seedPersonCalendar();
  const undo = await openPersonCalendar();
  const redo = page.getByRole('button', { name: '重做', exact: true });
  const tag = page.locator('.calendar-card .shift-tag');
  const clear = page.getByRole('button', { name: '清空当月', exact: true });
  const dialog = page.locator('.el-message-box');
  await clear.click();
  await dialog.getByText(/日历测试.*1 条排班.*可以撤销/).waitFor();
  await dialog.getByText('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  expect(await undo.isEnabled()).toBe(true);
  await tag.locator('.el-tag__close').click();
  await expect.poll(() => undo.getAttribute('aria-description')).toBe('将恢复日历测试 2月10日的早班');
  await clear.click();
  await page.getByText('日历测试 在当前月份暂无排班').waitFor();
  await undo.click();
  await tag.waitFor();
  await expect.poll(() => redo.isEnabled()).toBe(true);
  await clear.click();
  await dialog.getByRole('button', { name: '确认清空' }).click();
  await tag.waitFor({ state: 'hidden' });
  await expect.poll(() => redo.isDisabled()).toBe(true);
  await page.getByRole('button', { name: '清空当月排班', exact: true }).click();
  await page.getByText('当前月份暂无排班数据').waitFor();
  await undo.click();
  await tag.waitFor();
  await redo.click();
  await dialog.getByText(/确认重做 .*清空个人排班/).waitFor();
  await confirmHistory('重做');
  await tag.waitFor({ state: 'hidden' });
}, 30000);

test('整月清空跨视图恢复，重新打开后重做先预览涉及的月份和人数，取消后可再次确认', async () => {
  await seedPersonCalendar();
  await page.evaluate(async () => {
    const api = window.electronAPI!;
    const { id } = await api.invokeAppAction<{ id: string }>('people.create', {
      name: '小李', color: '#abcdef', baseRestDays: 8,
    });
    for (const date of ['2028-02-12', '2028-02-13']) {
      await api.invokeAppAction('schedule.assignShift', { personId: id, date, shiftId: 'shift-default-morning' });
    }
  });
  const undo = await openPersonCalendar();
  const dialog = page.locator('.el-message-box');
  await page.getByRole('button', { name: '清空当月排班', exact: true }).click();
  await dialog.getByText(/2028年2月 所有人的 3 条排班.*可以撤销/).waitFor();
  await dialog.getByRole('button', { name: '确认清空' }).click();
  await page.locator('.calendar-card .shift-tag').waitFor({ state: 'hidden' });
  await page.getByText('按日期', { exact: true }).click();
  await expect.poll(() => undo.getAttribute('aria-description')).toContain('2月的 3 条排班');
  await undo.click();
  const tags = page.locator('.el-table__row .schedule-tag');
  await expect.poll(() => tags.count()).toBe(3);
  await page.reload();
  const redo = page.getByRole('button', { name: '重做', exact: true });
  await redo.click();
  await dialog.getByText('确认重做 2028年2月 的清空当月排班').waitFor();
  expect(await dialog.innerText()).toContain('3 条排班');
  await dialog.getByText('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  expect(await tags.count()).toBe(3);
  await redo.click();
  await confirmHistory('重做');
  await expect.poll(() => tags.count()).toBe(0);
}, 30000);

test('返回月份后先编辑，连续撤销到旧排班时才确认，取消可直接重做本次编辑', async () => {
  await seedPersonCalendar();
  const undo = await openPersonCalendar();
  const card = page.locator('.calendar-card');
  const tag = card.locator('.shift-tag');
  await page.getByRole('button', { name: '下一月' }).click();
  await card.getByText('2028年03月').waitFor();
  await page.getByRole('button', { name: '上一月' }).click();
  await card.getByText('2028年02月').waitFor();
  await tag.locator('.el-tag__close').click();
  await tag.waitFor({ state: 'hidden' });
  await undo.click();
  await tag.waitFor();
  await undo.click();
  const dialog = page.locator('.el-message-box');
  await dialog.getByText('确认撤销 2028年2月 的新增排班').waitFor();
  await dialog.getByText('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  expect(await tag.isVisible()).toBe(true);
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await tag.waitFor({ state: 'hidden' });
}, 30000);

test('人员日历跨月编辑时撤销跟随操作月份，原月排班仍可单独撤销', async () => {
  await seedPersonCalendar();
  const undo = await openPersonCalendar();
  const card = page.locator('.calendar-card');
  const march = card.locator('.calendar-date-cell').filter({ hasText: '03-01' }).first();
  await march.click();
  await page.locator('.quick-select').getByText('早班', { exact: true }).click();
  await march.locator('.shift-tag').waitFor();
  await expect.poll(() => card.locator('.person-meta__sub').textContent()).toBe('2028年03月');
  await page.getByRole('button', { name: '上一月' }).click();
  await expect.poll(() => card.locator('.person-meta__sub').textContent()).toBe('2028年02月');
  await march.locator('.shift-tag .el-tag__close').click();
  await expect.poll(() => card.locator('.person-meta__sub').textContent()).toBe('2028年03月');
  await expect.poll(() => undo.getAttribute('aria-description')).toBe('将恢复日历测试 3月1日的早班');
  await undo.click();
  await march.locator('.shift-tag').waitFor();
  await page.getByRole('button', { name: '上一月' }).click();
  await expect.poll(() => card.locator('.person-meta__sub').textContent()).toBe('2028年02月');
  const februaryShift = card.locator('.calendar-date-cell').filter({ hasText: '02-10' }).locator('.shift-tag');
  await februaryShift.waitFor();
  await undo.click();
  const dialog = page.locator('.el-message-box');
  await dialog.getByText('确认撤销 2028年2月 的新增排班').waitFor();
  await dialog.getByText('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  expect(await februaryShift.isVisible()).toBe(true);
  await undo.click();
  await confirmHistory('撤销');
  await februaryShift.waitFor({ state: 'hidden' });
  await march.locator('.shift-tag').waitFor();
}, 30000);

test('配置管理页提供日志导出入口，字体设置立即生效并在刷新后保留', async () => {
  await page.getByRole('tab', { name: '配置管理' }).click();
  await page.getByRole('button', { name: '导出日志' }).waitFor();
  await page.getByText('大', { exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fontSize)).toBe('large');
  await page.getByText('字体大小已更新', { exact: true }).waitFor();

  await page.reload();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fontSize)).toBe('large');
  await page.getByRole('tab', { name: '配置管理' }).click();
  await page.getByRole('button', { name: '导出日志' }).waitFor();
}, 30000);

test('高度1000时够宽显示双栏，超过1000且足够宽才进入四宫格', async () => {
  const dashboard = page.locator('.dashboard-page');
  await dashboard.evaluate((element) => {
    Object.assign((element as HTMLElement).style, { width: '1100px', height: '1000px' });
  });
  const columns = page.locator('.dashboard-column-layout');
  await columns.waitFor();
  expect(await columns.locator('.dashboard-column').count()).toBe(2);

  await dashboard.evaluate((element) => {
    (element as HTMLElement).style.width = '1099px';
  });
  await page.locator('.dashboard-tabs-container').waitFor();

  await dashboard.evaluate((element) => {
    Object.assign((element as HTMLElement).style, { width: '1500px', height: '1000px' });
  });
  await columns.waitFor();

  await dashboard.evaluate((element) => {
    (element as HTMLElement).style.height = '1001px';
  });
  const grid = page.locator('.dashboard-grid');
  await grid.waitFor();
  expect(await grid.locator('.dashboard-grid-cell').count()).toBe(4);
  const gridCells = await grid.locator('.dashboard-grid-cell').evaluateAll((elements) =>
    elements.map((element) => {
      const bounds = element.getBoundingClientRect();
      return { width: bounds.width, height: bounds.height };
    }),
  );
  expect(gridCells.every((cell) => cell.width > 0 && cell.height > 0)).toBe(true);

  await dashboard.evaluate((element) => {
    (element as HTMLElement).style.height = '1000px';
  });
  await columns.waitFor();

  await dashboard.evaluate((element) => {
    Object.assign((element as HTMLElement).style, { width: '100%', height: '100%' });
  });
  await page.locator('.dashboard-tabs-container, .dashboard-column-layout').waitFor();
}, 15000);

async function checkControlsFit(selector: string) {
  await page.locator(selector).first().waitFor();
  const clipped = await page.locator(selector).evaluateAll((elements) =>
    elements.filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && (rect.left < -1 || rect.right > innerWidth + 1 ||
        element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1);
    }).map((element) => [element.className, element.textContent?.trim().slice(0, 16)]),
  );
  expect(clipped).toEqual([]);
}

async function checkScheduleToolbar() {
  await checkControlsFit('.page-header .el-button, .page-header .el-radio-button__inner');
  const header = page.locator('.page-header');
  const [undo, redo, month] = await Promise.all([
    header.getByRole('button', { name: '撤销', exact: true }).boundingBox(),
    header.getByRole('button', { name: '重做', exact: true }).boundingBox(),
    header.getByRole('group', { name: '月份切换' }).boundingBox(),
  ]);
  if (!undo || !redo || !month) throw new Error('排班工具栏控件不可见');
  expect(undo.x + undo.width).toBeLessThan(redo.x);
  expect(redo.x + redo.width).toBeLessThan(month.x);
  expect(undo.y + undo.height / 2).toBeCloseTo(month.y + month.height / 2, 0);
  expect(redo.y).toBe(undo.y);
}

test('三档字号下配置弹窗、排班工具栏和人员日历在常见窗口宽度内可用', async () => {
  await seedPersonCalendar();
  for (const width of [1100, 1366]) {
    await desktop.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setSize(w, 768), width);
    for (const [size, label, px] of [['small', '小', 13], ['standard', '标准', 14], ['large', '大', 16]] as const) {
      await page.getByRole('menuitem', { name: '基础配置' }).click();
      await page.getByRole('tab', { name: '配置管理' }).click();
      await page.getByText(label, { exact: true }).click();
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.fontSize)).toBe(size);
      await page.getByRole('button', { name: '修改密码' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText('确定').waitFor();
      await checkControlsFit('.el-dialog__footer .el-button');
      await dialog.getByText('取消').click();
      await dialog.waitFor({ state: 'hidden' });
      await page.getByRole('menuitem', { name: '排班管理' }).click();
      const fontSize = (selector: string) => page.locator(selector).first()
        .evaluate((element) => getComputedStyle(element).fontSize);
      expect(await fontSize('.person-tag .person-name')).toBe(px + 'px');
      expect(await fontSize('.schedule-cell .schedule-tag')).toBe((px - 3) + 'px');
      await checkScheduleToolbar();
      await page.getByText('按人员', { exact: true }).click();
      await page.locator('.calendar-card').getByText('日历测试').waitFor();
      expect(await fontSize('.calendar-card__header .person-name')).toBe((px + 2) + 'px');
      await checkControlsFit('.calendar-card__header .el-button, .calendar-card__header .el-tag');
      await checkControlsFit('.calendar-card .shift-tag');
      await checkScheduleToolbar();
    }
  }
}, 60000);

test('取消重置密码后清空输入，重新打开默认设置新密码，原密码仍可登录', async () => {
  await page.locator('.aside-bottom .el-button').click();
  const forgot = page.getByRole('button', { name: '忘记密码？' });
  const dialog = page.getByRole('dialog', { name: '重置登录密码' });
  const code = dialog.getByPlaceholder('请输入恢复码');
  const password = dialog.getByPlaceholder('请输入新密码');
  await forgot.click();
  await code.fill(randomUUID());
  await password.fill(randomUUID());
  await dialog.getByText('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  await forgot.click();
  expect(await code.inputValue()).toBe('');
  expect(await password.inputValue()).toBe('');
  await dialog.getByText('下次登录时创建', { exact: true }).click();
  await dialog.getByText('重置后需要重新创建登录密码，排班数据将保留。').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await forgot.click();
  await password.waitFor();
  await dialog.getByText('取消').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByPlaceholder('请输入登录密码').fill(loginPassword);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('menuitem', { name: '排班管理' }).waitFor();
}, 30000);

test('恢复码支持直接设置新密码和重新创建，重置后保留原有排班', async () => {
  await seedPersonCalendar();
  await page.locator('.aside-bottom .el-button').click();
  const forgot = page.getByRole('button', { name: '忘记密码？' });
  const dialog = page.getByRole('dialog', { name: '重置登录密码' });
  const code = dialog.getByPlaceholder('请输入恢复码');
  const confirm = dialog.getByRole('button', { name: '确认重置' });
  const newPassword = randomUUID();
  await forgot.click();
  await dialog.getByText('请向软件发布者索取恢复码。').waitFor();
  await code.fill(randomUUID());
  await dialog.getByPlaceholder('请输入新密码').fill(newPassword);
  await confirm.click();
  await page.getByText(/恢复码错误，还剩余/).waitFor();
  await code.fill(recoveryCode);
  await confirm.click();
  await dialog.waitFor({ state: 'hidden' });
  const password = page.getByPlaceholder('请输入登录密码');
  await password.fill(loginPassword);
  await password.press('Enter');
  await page.getByText(/密码错误，还剩余/).waitFor();
  await password.fill(newPassword);
  await password.press('Enter');
  await page.locator('.aside-bottom .el-button').click();
  await forgot.click();
  await code.fill(recoveryCode);
  await dialog.getByText('下次登录时创建', { exact: true }).click();
  await confirm.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByPlaceholder('请创建登录密码').fill(loginPassword);
  await page.getByPlaceholder('请再次输入登录密码').fill(loginPassword);
  await page.getByRole('button', { name: '创建并进入' }).click();
  await page.getByRole('menuitem', { name: '排班管理' }).waitFor();
  expect(await page.evaluate(() => window.electronAPI!.invokeAppAction('schedules.getAll')))
    .toMatchObject([{ date: '2028-02-10', shiftId: 'shift-default-morning' }]);
}, 30000);
