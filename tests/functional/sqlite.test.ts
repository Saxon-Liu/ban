import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import initSqlJs from 'sql.js';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SQLiteAppService } from '../../electron/sqliteApp';
import {
  exportConfiguration, holidayService, importConfiguration, repositories, scheduleService, settingsService,
} from '@/api';
import { BUILTIN_HOLIDAY_PAYLOAD } from '@/data/builtinHolidays';
import { assertImportPayload, validateImportData } from '@/services/configTransfer';
import { excelExportService } from '@/services/excelExport';
import { getDateString, sortCellSchedules } from '@/utils/common';
import {
  clearAuthSession, createInitialPassword, getAuthState, isAuthSessionValid, loginWithSecret, refreshAuthSessionExpiry,
} from '@/utils/auth';
import { changeLoginPassword } from '@/utils/credentials';
import legacyArchivedPerson from '../fixtures/config-import/legacy-v1-archived-person.json';
import legacyMissingPerson from '../fixtures/config-import/legacy-v1-missing-person.json';
import legacyMissingShift from '../fixtures/config-import/legacy-v1-missing-shift.json';
import legacyWithSchedules from '../fixtures/config-import/legacy-v1-with-schedules.json';
import legacyExport from '../fixtures/config-import/legacy-v1.3.1-export.json';

const { people, shifts, schedules, extraRestConfigs } = repositories;
const person = { name: '陈一', color: '#123456', baseRestDays: 8 };
const month = '2028-02';
const day = { month, date: '2028-02-28', shiftId: 'shift-default-morning' };
const rest = 'shift-default-rest';
let directory: string;
let dbFile: string;
let app: SQLiteAppService;

async function reopen() {
  app = await SQLiteAppService.create(directory);
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ban-test-'));
  dbFile = join(directory, 'data', 'ban.sqlite');
  await reopen();
  vi.stubGlobal('window', {
    electronAPI: {
      isElectron: true,
      invokeAppAction: async (action: string, ...args: unknown[]) =>
        structuredClone(await app.invoke(action, structuredClone(args))),
    },
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

test('已有排班但未设置本机密码时可创建密码，重启后只能使用已保存的密码', async () => {
  const { id: personId } = await people.create(person);
  const item = await schedules.create({ ...day, personId });
  await reopen();
  const password = crypto.randomUUID();
  expect(await getAuthState()).toMatchObject({ initialized: false, canResetPassword: false });
  expect(await loginWithSecret(password)).toBe(false);
  await expect(createInitialPassword('   ')).rejects.toThrow('密码至少');
  expect(await createInitialPassword(password)).toBe(true);
  expect(await refreshAuthSessionExpiry()).toBe(true);
  await clearAuthSession();
  expect(await isAuthSessionValid()).toBe(false);
  await reopen();
  expect((await getAuthState()).initialized).toBe(true);
  await expect(createInitialPassword(crypto.randomUUID())).rejects.toThrow('密码已初始化');
  expect(await loginWithSecret(password)).toBe(true);
  expect(await isAuthSessionValid()).toBe(true);
  expect(await schedules.getAll()).toEqual([item]);
});

test('修改密码与会话失效一起持久化，初始化可选择保留密码或重新创建', async () => {
  const original = crypto.randomUUID();
  const replacement = crypto.randomUUID();
  await createInitialPassword(original);
  expect(await changeLoginPassword(crypto.randomUUID(), replacement)).toBe(false);
  await mkdir(dbFile + '.tmp');
  await expect(changeLoginPassword(original, replacement)).rejects.toThrow();
  await rmdir(dbFile + '.tmp');
  expect(await isAuthSessionValid()).toBe(true);
  expect(await changeLoginPassword(original, replacement)).toBe(true);
  expect(await isAuthSessionValid()).toBe(false);
  app.reinitialize({ resetPassword: false });
  await reopen();
  expect(await loginWithSecret(original)).toBe(false);
  expect(await loginWithSecret(replacement)).toBe(true);
  app.reinitialize({ resetPassword: true });
  expect(await isAuthSessionValid()).toBe(false);
  await reopen();
  expect((await getAuthState()).initialized).toBe(false);
  expect(await loginWithSecret(replacement)).toBe(false);
  expect(await createInitialPassword(crypto.randomUUID())).toBe(true);
});

test('编辑保留编号、创建时间、顺序和关联排班，重启后仍能读取', async () => {
  const original = await people.create(person);
  const item = await schedules.create({ ...day, personId: original.id });
  const patch = { name: '陈二', color: '#abcdef', baseRestDays: 0 };
  await people.update(original.id, patch);
  await reopen();
  expect(await people.getAll()).toMatchObject([{
    ...patch, id: original.id, order: original.order, createdAt: original.createdAt, archivedAt: null,
  }]);
  expect(await schedules.getByPersonAndMonth(original.id, month)).toEqual([item]);
  expect(await people.isNameExists(patch.name, original.id)).toBe(false);
  expect(await people.isNameExists(patch.name)).toBe(true);
});

test('落盘失败后回到已保存状态，下次成功保存不会夹带失败的修改', async () => {
  const original = await people.create(person);
  const blocked = dbFile + '.tmp';
  await mkdir(blocked);
  await expect(people.update(original.id, { name: '意外修改' })).rejects.toThrow();
  await rmdir(blocked);
  expect(await people.getById(original.id)).toEqual(original);
  await settingsService.updateSettings({ fontSize: 16 });
  await reopen();
  expect(await people.getById(original.id)).toEqual(original);
  expect(await settingsService.getSettings()).toEqual({ fontSize: 16 });
  await people.update(original.id, { name: '重试成功' });
  expect(await people.isNameExists('重试成功')).toBe(true);
});

test('同名人员按编号排序，批处理中途失败时撤销全部更新', async () => {
  const [a, b] = await people.batchCreate([person, person]);
  await people.batchUpdate([{ id: a.id, data: { order: 2 } }, { id: b.id, data: { order: 1 } }]);
  await expect(people.batchUpdate([
    { id: a.id, data: { name: '已改名' } }, { id: 'missing', data: { order: 1 } },
  ])).rejects.toThrow('人员不存在');
  expect((await people.getAll()).map(p => p.id)).toEqual([b.id, a.id]);
  expect((await people.getById(a.id))?.name).toBe(person.name);
});

test('归档人员只保留历史排班，重新添加同名人员有独立编号', async () => {
  const { id } = await people.create(person);
  const today = getDateString();
  const dates = ['2001-01-01', today, '2099-12-31'];
  await schedules.batchCreate(dates.map(date => ({ ...day, date, month: date.slice(0, 7), personId: id })));
  await people.delete(id);
  expect(await people.getAll()).toEqual([]);
  expect(await people.isNameExists(person.name)).toBe(false);
  expect(await schedules.getAll()).toMatchObject([{ personId: id, date: dates[0] }]);
  expect((await exportConfiguration(true)).data.schedules).toHaveLength(0);
  expect((await exportConfiguration(true, true)).data.schedules).toHaveLength(1);
  await expect(schedules.create({ ...day, personId: id })).rejects.toThrow('人员已删除');
  expect((await people.create(person)).id).not.toBe(id);
});

test('系统休息班不可删除，普通班归档后保留记录并禁止继续排班', async () => {
  await expect(shifts.delete(rest)).rejects.toThrow('不可删除');
  const { id: personId } = await people.create(person);
  const { id: shiftId } = await shifts.create({ name: '晚班', color: '#aaaaaa', isRest: false });
  await shifts.update(shiftId, { name: '夜班' });
  await schedules.create({ ...day, personId, shiftId });
  await shifts.delete(shiftId);
  expect(await shifts.isNameExists('夜班')).toBe(false);
  expect(await shifts.hasScheduleRecords(shiftId)).toBe(true);
  await expect(schedules.create({ ...day, personId, shiftId })).rejects.toThrow('班次已删除');
});

test('补休按年月更新，人员统计包含月休、补休和已排休', async () => {
  const { id } = await people.create({ ...person, baseRestDays: 0 });
  await schedules.create({ ...day, personId: id, shiftId: rest });
  expect((await people.getAllWithStatistics(month))[0].statistics?.isOverRest).toBe(true);
  const config = { year: 2028, month: 2, extraRestDays: 1 };
  const original = await extraRestConfigs.create(config);
  await extraRestConfigs.batchUpsert([{ ...config, extraRestDays: 3 }, { ...config, month: 3 }]);
  expect(await extraRestConfigs.getByYear(2028)).toHaveLength(2);
  expect((await extraRestConfigs.getByYearAndMonth(2028, 2))?.id).toBe(original.id);
  expect((await people.getAllWithStatistics(month))[0].statistics).toMatchObject({
    extraRestDays: 3, scheduledRestDays: 1, remainingRestDays: 2, isOverRest: false,
  });
});

test('同班重复点击幂等，跨班冲突与批量冲突都禁止写入', async () => {
  const { id: personId } = await people.create(person);
  const input = { ...day, personId };
  const { schedule } = await scheduleService.assignShiftToPerson(input);
  expect(await scheduleService.assignShiftToPerson(input)).toEqual({ outcome: 'same-shift', schedule });
  await expect(scheduleService.assignShiftToPerson({ ...input, shiftId: rest })).rejects.toThrow('不能重复安排');
  await expect(schedules.batchCreate([{ ...input, date: '2028-02-29' }, input])).rejects.toThrow('不能重复安排');
  expect(await schedules.getAll()).toEqual([schedule]);
});

test('拖拽插入、排序、同日换班及清空个人和整月排班', async () => {
  const [a, b] = await people.batchCreate([person, { ...person, name: '小李' }]);
  const first = await scheduleService.appendScheduleToCell({ ...day, personId: a.id });
  const inserted = await scheduleService.insertScheduleIntoCell({ ...day, personId: b.id, targetIndex: 0 });
  expect(inserted.updated).toMatchObject([{ id: first.id, order: 2 }]);
  const reordered = await scheduleService.reorderSchedulesInCell({
    ...day, personId: a.id, targetIndex: 0, schedules: await schedules.getAll(),
  });
  expect(reordered).toMatchObject([{ personId: a.id, order: 1 }, { personId: b.id, order: 2 }]);
  const result = await scheduleService.moveScheduleToCell({
    personId: a.id, sourceDate: day.date, sourceShiftId: day.shiftId, targetDate: day.date,
    targetShiftId: rest, month, targetIndex: 0,
  });
  expect(result.movedSchedule).toMatchObject({ id: first.id, shiftId: rest });
  expect(await scheduleService.clearPersonMonthSchedules(a.id, month)).toBe(1);
  expect(await schedules.getByMonth(month)).toMatchObject([{ personId: b.id }]);
  expect(await scheduleService.clearMonthSchedules(month)).toBe(1);
  expect(await scheduleService.clearMonthSchedules(month)).toBe(0);
});

test.each(['copy', 'move'] as const)('整格 %s 跳过冲突，保留冲突人员的原排班', async (mode) => {
  const [a, b] = await people.batchCreate([person, { ...person, name: '小李' }]);
  const targetDate = '2028-02-29';
  await schedules.batchCreate([
    { ...day, personId: a.id }, { ...day, personId: b.id },
    { ...day, personId: b.id, shiftId: rest, date: targetDate },
  ]);
  const params = {
    sourceDate: day.date, sourceShiftId: day.shiftId, targetDate, targetShiftId: day.shiftId,
    month, schedules: await schedules.getAll(), mode,
  };
  await expect(scheduleService.transferCellSchedules({ ...params, targetDate: day.date, mode: 'copy' }))
    .rejects.toThrow('同一天内不能复制');
  expect(await scheduleService.transferCellSchedules(params)).toMatchObject({
    createdCount: 1, conflictCount: 1, skippedPersonIds: [b.id],
  });
  expect(await schedules.getByDate(targetDate)).toHaveLength(2);
  expect(await schedules.getByDate(day.date)).toHaveLength(mode === 'copy' ? 2 : 1);
  expect(await schedules.getByPersonAndDate(b.id, day.date)).toBeTruthy();
  expect(await scheduleService.getUndo(month)).toMatchObject({
    personIds: [a.id],
    before: mode === 'move' ? { date: day.date, shiftId: day.shiftId } : null,
    after: { date: targetDate, shiftId: day.shiftId },
  });
  const transferred = await schedules.getAll();
  await undoLast();
  expect(await schedules.getAll()).toEqual(expect.arrayContaining(params.schedules));
  expect(await schedules.getAll()).toHaveLength(params.schedules.length);
  await redoLast();
  expect(await schedules.getAll()).toEqual(expect.arrayContaining(transferred));
  expect(await schedules.getAll()).toHaveLength(transferred.length);
});

async function undoLast(targetMonth = month) {
  const entry = await scheduleService.getUndo(targetMonth);
  expect(entry).toBeTruthy();
  await scheduleService.undo(targetMonth, entry!.id);
}

async function redoLast(targetMonth = month) {
  const entry = await scheduleService.getRedo(targetMonth);
  expect(entry).toBeTruthy();
  await scheduleService.redo(targetMonth, entry!.id);
}

test('新增和删除可撤销，重复操作、日期冲突和失效请求不覆盖最新记录', async () => {
  const { id: personId } = await people.create(person);
  const input = { ...day, personId };
  const { schedule } = await scheduleService.assignShiftToPerson(input);
  const first = await scheduleService.getUndo(month);
  await scheduleService.assignShiftToPerson(input);
  await expect(scheduleService.assignShiftToPerson({ ...input, shiftId: rest })).rejects.toThrow();
  expect(await scheduleService.getUndo(month)).toEqual(first);
  await scheduleService.removeScheduleByIdentity(personId, day.date, day.shiftId);
  await expect(scheduleService.undo(month, first!.id)).rejects.toThrow('撤销记录已更新');
  expect(await schedules.getAll()).toEqual([]);
  await reopen();
  expect(await scheduleService.getUndo(month)).toMatchObject({
    personIds: [personId], before: { date: day.date, shiftId: day.shiftId }, after: null,
  });
  await undoLast();
  expect(await schedules.getAll()).toEqual([schedule]);
  await scheduleService.appendScheduleToCell({ ...input, date: '2028-02-29' });
  await undoLast();
  expect(await schedules.getAll()).toEqual([schedule]);
});

test('撤销插入、排序、单人移动后还原两格顺序、编号和时间', async () => {
  const [a, b, c] = await people.batchCreate([person, { ...person, name: '小李' }, { ...person, name: '小张' }]);
  const targetDate = '2028-02-29';
  const original = await schedules.batchCreate([
    { ...day, personId: a.id, order: 1 }, { ...day, personId: b.id, order: 2 },
    { ...day, date: targetDate, personId: c.id, order: 1 },
  ]);
  const restore = async () => {
    await undoLast();
    expect(await schedules.getAll()).toHaveLength(original.length);
    expect(await schedules.getAll()).toEqual(expect.arrayContaining(original));
  };
  await scheduleService.insertScheduleIntoCell({ ...day, personId: c.id, targetIndex: 0 });
  expect(await scheduleService.getUndo(month)).toMatchObject({ personIds: [c.id], before: null });
  await restore();
  await scheduleService.reorderSchedulesInCell({ ...day, personId: b.id, targetIndex: 0, schedules: original });
  const cell = { date: day.date, shiftId: day.shiftId };
  expect(await scheduleService.getUndo(month)).toMatchObject({
    personIds: expect.arrayContaining([a.id, b.id]), before: cell, after: cell,
  });
  await restore();
  await scheduleService.moveScheduleToCell({
    personId: b.id, sourceShiftId: day.shiftId, sourceDate: day.date,
    targetDate, targetShiftId: day.shiftId, month, targetIndex: 0,
  });
  expect(await scheduleService.getUndo(month)).toMatchObject({
    personIds: [b.id], before: cell, after: { date: targetDate, shiftId: day.shiftId },
  });
  await restore();
});

test('删除后同格排序按实际位置确认人员，排除仅补齐序号的人员', async () => {
  const [a, b, c, d] = await people.batchCreate(['甲', '乙', '丙', '丁'].map(name => ({ ...person, name })));
  for (const row of [a, b, c, d]) {
    await scheduleService.appendScheduleToCell({ ...day, personId: row.id });
  }
  await scheduleService.removeScheduleByIdentity(a.id, day.date, day.shiftId);
  const original = sortCellSchedules(await schedules.getByDate(day.date));
  await scheduleService.reorderSchedulesInCell({ ...day, personId: c.id, targetIndex: 0, schedules: original });
  const reordered = sortCellSchedules(await schedules.getByDate(day.date));
  await reopen();
  expect((await scheduleService.getUndo(month))?.personIds).toEqual([c.id, b.id]);
  await undoLast();
  expect(sortCellSchedules(await schedules.getByDate(day.date))).toEqual(original);
  expect((await scheduleService.getRedo(month))?.personIds).toEqual([b.id, c.id]);
  await redoLast();
  expect(sortCellSchedules(await schedules.getByDate(day.date))).toEqual(reordered);
});

test('导入的同格排班序号与创建时间相同时，删除、重启和撤销后仍保留原顺序', async () => {
  const staff = ['丙', '乙', '甲'].map((name, index) => ({ ...person, id: `p-${3 - index}`, name }));
  const createdAt = new Date('2028-01-01T00:00:00Z');
  await importConfiguration({
    people: staff,
    shifts: [{ id: day.shiftId, name: '早班' }],
    schedules: staff.map(row => ({ ...day, id: `row-${row.id}`, personId: row.id, order: 0, createdAt })),
  }, { replaceAllBeforeImport: true, importArchivedPeople: true });
  const original = sortCellSchedules(await schedules.getByMonth(month));
  expect(original.map(row => row.personId)).toEqual(['p-1', 'p-2', 'p-3']);
  await scheduleService.removeScheduleByIdentity('p-1', day.date, day.shiftId);
  await reopen();
  await undoLast();
  await reopen();
  expect(sortCellSchedules(await schedules.getByMonth(month))).toEqual(original);
  const moved = await scheduleService.reorderSchedulesInCell({ ...day, personId: 'p-3', targetIndex: 0, schedules: original });
  expect(moved?.map(row => row.personId)).toEqual(['p-3', 'p-1', 'p-2']);
  await undoLast();
  expect(sortCellSchedules(await schedules.getByMonth(month))).toEqual(original);
});

test('每月独立撤销，不允许跨月操作，清空一个月不影响其他月份', async () => {
  const { id: personId } = await people.create(person);
  const other = '2028-03';
  await scheduleService.assignShiftToPerson({ ...day, personId });
  const first = await scheduleService.getUndo(month);
  await scheduleService.assignShiftToPerson({ ...day, personId, date: '2028-03-01' });
  await expect(scheduleService.undo(other, first!.id)).rejects.toThrow();
  await expect(scheduleService.appendScheduleToCell({ ...day, personId, date: '2028-03-02' })).rejects.toThrow();
  await scheduleService.clearMonthSchedules(other);
  expect(await scheduleService.getUndo(other)).toMatchObject({ clearedCount: 1, personIds: [personId] });
  expect(await scheduleService.getUndo(month)).toEqual(first);
  await undoLast();
  expect(await schedules.getAll()).toEqual([]);
  await undoLast(other);
  await scheduleService.assignShiftToPerson({ ...day, personId, date: '2028-03-02' });
  expect(await scheduleService.getRedo(other)).toBeNull();
  await redoLast();
  expect(await schedules.getByMonth(month)).toHaveLength(1);
  expect(await schedules.getByMonth(other)).toHaveLength(2);
});

test('同一毫秒连续排班每月仅保留最近 20 步，重启后能按原顺序全部重做', async () => {
  const { id: personId } = await people.create(person);
  const fixedTime = new Date('2028-02-01T00:00:00Z').toISOString();
  vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(fixedTime);
  for (let index = 1; index <= 21; index++) {
    const date = `${month}-${String(index).padStart(2, '0')}`;
    await scheduleService.appendScheduleToCell({ ...day, personId, date });
  }
  const original = await schedules.getByMonth(month);
  for (let index = 20; index > 0; index--) {
    expect((await scheduleService.getUndo(month))?.after?.date).toBe(original[index].date);
    await undoLast();
  }
  expect(await scheduleService.getUndo(month)).toBeNull();
  expect(await schedules.getByMonth(month)).toEqual([original[0]]);
  await reopen();
  for (let index = 1; index <= 20; index++) {
    expect((await scheduleService.getRedo(month))?.after?.date).toBe(original[index].date);
    await redoLast();
  }
  expect(await schedules.getByMonth(month)).toEqual(original);
  expect(await scheduleService.getRedo(month)).toBeNull();
});

test('清空个人和整月各占一步，空操作和冲突保留两侧记录，新的实际编辑舍弃重做', async () => {
  const [a, b] = await people.batchCreate([person, { ...person, name: '小李' }]);
  const input = { ...day, personId: a.id };
  const rows = await schedules.batchCreate([
    input, { ...input, date: '2028-02-29', shiftId: rest }, { ...day, personId: b.id },
  ]);
  expect(await scheduleService.clearPersonMonthSchedules(a.id, month)).toBe(2);
  expect(await scheduleService.getUndo(month)).toMatchObject({ personIds: [a.id], clearedCount: 2 });
  expect(await schedules.getByMonth(month)).toEqual([rows[2]]);
  await undoLast();
  expect(await schedules.getByMonth(month)).toEqual(expect.arrayContaining(rows));
  await redoLast();
  expect(await scheduleService.clearMonthSchedules(month)).toBe(1);
  const clear = await scheduleService.getUndo(month);
  expect(await scheduleService.clearMonthSchedules(month)).toBe(0);
  expect(await scheduleService.getUndo(month)).toEqual(clear);
  await undoLast();
  const undo = await scheduleService.getUndo(month);
  const redo = await scheduleService.getRedo(month);
  await reopen();
  expect(await scheduleService.clearPersonMonthSchedules(a.id, month)).toBe(0);
  await scheduleService.assignShiftToPerson({ ...day, personId: b.id });
  await expect(scheduleService.assignShiftToPerson({ ...day, personId: b.id, shiftId: rest })).rejects.toThrow();
  expect(await scheduleService.getUndo(month)).toEqual(undo);
  expect(await scheduleService.getRedo(month)).toEqual(redo);
  await undoLast();
  await expect(scheduleService.redo(month, redo!.id)).rejects.toThrow('重做记录已更新');
  expect(await schedules.getByMonth(month)).toEqual(expect.arrayContaining(rows));
  await scheduleService.clearMonthSchedules(month);
  expect(await scheduleService.getRedo(month)).toBeNull();
  expect(await scheduleService.getUndo(month)).toMatchObject({
    personIds: expect.arrayContaining([a.id, b.id]), clearedCount: 3, before: null, after: null,
  });
  expect((await scheduleService.getUndo(month))?.personIds).toHaveLength(2);
  await undoLast();
  expect(await schedules.getByMonth(month)).toEqual(expect.arrayContaining(rows));
  await redoLast();
  expect(await schedules.getAll()).toEqual([]);
});

test('撤销落盘失败后，内存与重启后的数据库保留原操作，可再次撤销', async () => {
  const { id: personId } = await people.create(person);
  const added = await scheduleService.appendScheduleToCell({ ...day, personId });
  const entry = await scheduleService.getUndo(month);
  const blocked = dbFile + '.tmp';
  await mkdir(blocked);
  await expect(scheduleService.undo(month, entry!.id)).rejects.toThrow();
  expect(await schedules.getAll()).toEqual([added]);
  expect(await scheduleService.getUndo(month)).toEqual(entry);
  await rmdir(blocked);
  await reopen();
  expect(await schedules.getAll()).toEqual([added]);
  await undoLast();
  expect(await schedules.getAll()).toEqual([]);
  const redo = await scheduleService.getRedo(month);
  await mkdir(blocked);
  await expect(scheduleService.redo(month, redo!.id)).rejects.toThrow();
  expect(await schedules.getAll()).toEqual([]);
  await rmdir(blocked);
  await reopen();
  expect(await scheduleService.getRedo(month)).toEqual(redo);
  await redoLast();
  expect(await schedules.getAll()).toEqual([added]);
  await expect(scheduleService.undo(month, entry!.id)).rejects.toThrow('撤销记录已更新');
});

test.each(['person', 'shift', 'import', 'reset'] as const)('%s 操作后清理过期撤销和重做记录', async (mode) => {
  const { id: personId } = await people.create(person);
  await scheduleService.assignShiftToPerson({ ...day, personId });
  await scheduleService.clearMonthSchedules(month);
  await undoLast();
  expect(await scheduleService.getUndo(month)).toBeTruthy();
  expect(await scheduleService.getRedo(month)).toBeTruthy();
  if (mode === 'person') await people.delete(personId);
  if (mode === 'shift') await shifts.delete(day.shiftId);
  if (mode === 'import') await importConfiguration({ people: [], shifts: [] }, {
    importArchivedPeople: true, replaceAllBeforeImport: false,
  });
  if (mode === 'reset') app.reinitialize();
  expect(await scheduleService.getUndo(month)).toBeNull();
  expect(await scheduleService.getRedo(month)).toBeNull();
});

test('配置 JSON 备份清空再恢复，保留人员、班次、补休和排班', async () => {
  const { id } = await people.create(person);
  await extraRestConfigs.create({ year: 2028, month: 2, extraRestDays: 3 });
  const item = await schedules.create({ ...day, personId: id });
  const backup = JSON.parse(JSON.stringify(await exportConfiguration(true, true)));
  assertImportPayload(backup);
  const { data } = validateImportData(backup.data);
  await people.create({ ...person, name: '新建' });
  await importConfiguration(data, { importArchivedPeople: true, replaceAllBeforeImport: true });
  await reopen();
  expect(await people.getAll()).toMatchObject([{ id, ...person }]);
  expect(await schedules.getAll()).toMatchObject([{ id: item.id, personId: id, ...day }]);
  expect(await shifts.getDefaultShifts()).toMatchObject([{ id: rest }]);
  expect(await extraRestConfigs.getAll()).toMatchObject([{ extraRestDays: 3 }]);
  expect((await exportConfiguration(false)).data.schedules).toBeUndefined();
});

test('旧版 v1 JSON 导入 SQLite 后保留人员、排班和补休配置', async () => {
  assertImportPayload(legacyWithSchedules);
  const { data } = validateImportData(legacyWithSchedules.data);

  await importConfiguration(data, { importArchivedPeople: true, replaceAllBeforeImport: true });

  expect(await people.getAll()).toMatchObject([
    { id: 'legacy-person-101', name: '排班人员甲' },
    { id: 'legacy-person-102', name: '排班人员乙' },
  ]);
  expect(await schedules.getAll()).toMatchObject([
    { id: 'legacy-schedule-101', personId: 'legacy-person-101', shiftId: 'legacy-shift-101' },
    { id: 'legacy-schedule-102', personId: 'legacy-person-102', shiftId: 'shift-default-rest' },
  ]);
  expect(await extraRestConfigs.getByYearAndMonth(2025, 2)).toMatchObject({
    id: 'legacy-rest-config-101',
    extraRestDays: 2,
  });
});

test.each([
  { replaceAllBeforeImport: false, importArchivedPeople: false },
  { replaceAllBeforeImport: false, importArchivedPeople: true },
  { replaceAllBeforeImport: true, importArchivedPeople: false },
  { replaceAllBeforeImport: true, importArchivedPeople: true },
])('导入 v1.3.1 实际导出的模拟备份，清空=$replaceAllBeforeImport，含归档=$importArchivedPeople', async (options) => {
  const local = await people.create(person);
  const localShift = await scheduleService.appendScheduleToCell({ ...day, personId: local.id });
  assertImportPayload(legacyExport);
  const { data, repairs } = validateImportData(legacyExport.data);
  expect(repairs).toEqual([]);
  await importConfiguration(data, options);
  await reopen();

  const [active, archived] = legacyExport.data.people;
  const restored = await people.getAllIncludingArchived();
  expect(restored.map((item) => item.id).sort()).toEqual([
    active.id,
    ...(options.importArchivedPeople ? [archived.id] : []),
    ...(options.replaceAllBeforeImport ? [] : [local.id]),
  ].sort());
  if (options.importArchivedPeople) {
    expect(restored.find((item) => item.id === archived.id)?.archivedAt).toBe(archived.archivedAt);
  }
  const expected = legacyExport.data.schedules.filter((item) =>
    options.importArchivedPeople || item.personId === active.id,
  );
  expect(await schedules.getByMonth('2024-02')).toHaveLength(expected.length);
  expect(await schedules.getByMonth('2024-02')).toEqual(expect.arrayContaining(expected));
  expect(await schedules.getByMonth(month)).toEqual(options.replaceAllBeforeImport ? [] : [localShift]);
  expect(await scheduleService.getUndo(month)).toBeNull();
  expect(await shifts.getAll()).toMatchObject(legacyExport.data.shifts.map(({ id, name, isRest }) => ({ id, name, isRest })));
  expect(await extraRestConfigs.getByYearAndMonth(2024, 2)).toMatchObject({ extraRestDays: 2 });
});

test('旧版已删除人员导入选项控制人员和历史排班恢复范围', async () => {
  assertImportPayload(legacyArchivedPerson);
  const { data } = validateImportData(legacyArchivedPerson.data);

  await importConfiguration(data, { importArchivedPeople: false, replaceAllBeforeImport: true });
  expect(await people.getAll()).toMatchObject([{ id: 'legacy-person-active', name: '活动人员' }]);
  expect(await schedules.getAll()).toMatchObject([{ id: 'legacy-schedule-active' }]);

  await importConfiguration(data, { importArchivedPeople: true, replaceAllBeforeImport: true });
  expect(await people.getAllIncludingArchived()).toMatchObject([
    { id: 'legacy-person-active', archivedAt: null },
    { id: 'legacy-person-archived', archivedAt: expect.any(String) },
  ]);
  expect(await schedules.getAll()).toHaveLength(2);
});

test('旧版缺失人员和缺失班次的历史排班通过占位记录保留', async () => {
  assertImportPayload(legacyMissingPerson);
  const missingPersonData = validateImportData(legacyMissingPerson.data).data;
  await importConfiguration(missingPersonData, { importArchivedPeople: false, replaceAllBeforeImport: true });
  expect(await people.getAllIncludingArchived()).toMatchObject([
    { id: 'legacy-person-missing', name: '导入补全人员1', archivedAt: expect.any(String) },
  ]);
  expect(await schedules.getAll()).toMatchObject([{ id: 'legacy-schedule-missing-person' }]);

  assertImportPayload(legacyMissingShift);
  const missingShiftData = validateImportData(legacyMissingShift.data).data;
  await importConfiguration(missingShiftData, { importArchivedPeople: false, replaceAllBeforeImport: true });
  expect(await shifts.getAllIncludingArchived()).toMatchObject([
    { id: 'legacy-shift-missing', name: '导入补全班次1', archivedAt: expect.any(String) },
  ]);
  expect(await schedules.getAll()).toMatchObject([{ id: 'legacy-schedule-missing-shift' }]);
});

test.each([true, false])('导入同日冲突原子回滚，清空模式 %s', async (replaceAllBeforeImport) => {
  const original = await people.create(person);
  const first = await schedules.create({ ...day, personId: original.id });
  const conflict = { ...first, id: 'other', shiftId: rest };
  const data = {
    people: [{ ...original, name: '错误修改' }], shifts: await shifts.getAll(),
    schedules: replaceAllBeforeImport ? [first, conflict] : [conflict],
  };
  await expect(importConfiguration(data, { importArchivedPeople: true, replaceAllBeforeImport })).rejects.toThrow('不能重复安排');
  expect(await people.getAll()).toEqual([original]);
  await reopen();
  expect(await schedules.getAll()).toEqual([first]);
});

test('旧版 SQLite 迁移保留历史记录，重复启动不重复迁移', async () => {
  const { id } = await people.create(person);
  const item = await schedules.create({ ...day, personId: id });
  const SQL = await initSqlJs();
  const legacy = new SQL.Database(await readFile(dbFile));
  legacy.run('DELETE FROM schema_migrations WHERE version > 1');
  legacy.run('DROP TABLE undo_history');
  legacy.run('CREATE UNIQUE INDEX legacy_slot ON schedules(person_id, date)');
  await writeFile(dbFile, legacy.export());
  legacy.close();
  await reopen();
  await people.update(id, { baseRestDays: 0 });
  await reopen();
  expect(await schedules.getAll()).toEqual([item]);
  expect((await people.getById(id))?.baseRestDays).toBe(0);
  const migrated = new SQL.Database(await readFile(dbFile));
  expect(migrated.exec('SELECT version FROM schema_migrations ORDER BY version')[0].values).toEqual([[1], [2], [3]]);
  migrated.close();
});

test('升级 v2 单步记录后可继续撤销和重做，配置备份只包含业务数据', async () => {
  const { id: personId } = await people.create(person);
  const item = await scheduleService.appendScheduleToCell({ ...day, personId });
  const entry = await scheduleService.getUndo(month);
  const SQL = await initSqlJs();
  const legacy = new SQL.Database(await readFile(dbFile));
  legacy.run('DELETE FROM schema_migrations WHERE version = 3');
  legacy.run('DROP INDEX idx_history_month_direction');
  legacy.run('ALTER TABLE undo_history DROP COLUMN undone');
  await writeFile(dbFile, legacy.export());
  legacy.close();
  await reopen();
  expect(await scheduleService.getUndo(month)).toEqual(entry);
  expect(await scheduleService.getRedo(month)).toBeNull();
  await undoLast();
  await reopen();
  const backup = await exportConfiguration(true, true);
  expect(JSON.stringify(backup)).not.toContain(item.id);
  await redoLast();
  expect(await schedules.getAll()).toEqual([item]);
});

test.each(['2028-02-30', '2029-02-01'])('节假日日期 %s 无效或年份不匹配时保留上次导入', async (date) => {
  const entry = { date: '2028-02-29', name: '测试假日', type: 'public_holiday' };
  const payload = { year: 2028, region: 'CN', dates: [entry] };
  await holidayService.importHolidayJson(payload);
  await expect(holidayService.importHolidayJson({ ...payload, dates: [{ ...entry, date }] })).rejects.toThrow('日期格式无效');
  const days = await holidayService.getEffectiveMonthDateMap('CN', '2028-02');
  expect(days.get(entry.date)).toMatchObject({ label: entry.name, marker: '休' });
});

test('远程节假日源均返回 404 时记录失败状态并保留内置日历', async () => {
  const { year, dates } = BUILTIN_HOLIDAY_PAYLOAD.data;
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
  await expect(holidayService.syncYearFromRemote(year)).rejects.toThrow('未找到');
  expect((await holidayService.getManagementSummary()).syncStates).toMatchObject([{ year, lastSyncStatus: 'failed' }]);
  expect((await holidayService.getYearStats('CN', year)).total).toBe(dates.length);
});

test('手动节假日优先于远程和内置，清理后按来源回退', async () => {
  const { year, dates } = BUILTIN_HOLIDAY_PAYLOAD.data;
  const { date } = dates[0];
  const payload = { year, region: 'CN', dates: [{ date, name: '远程', type: 'transfer_workday' }] };
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(payload));
  await holidayService.syncYearFromRemote(year);
  await holidayService.importHolidayJson({ ...payload, dates: [{ ...payload.dates[0], name: '手动' }] });
  const getEntry = async () => (await holidayService.getEffectiveMonthDateMap('CN', date.slice(0, 7))).get(date);
  expect(await getEntry()).toMatchObject({ label: '手动', marker: '班' });
  await holidayService.clearManualImportData();
  expect(await getEntry()).toMatchObject({ label: '远程' });
  await holidayService.clearRemoteData();
  expect(await getEntry()).toMatchObject({ source: 'builtin' });
});

test('同名班次导出 Excel 仍按编号区分，闰日记录出现在最后一行', async () => {
  const { Workbook } = await import('exceljs');
  const staff = await people.batchCreate([person, { ...person, name: '小李' }]);
  const shift = { name: '早班', isRest: false, color: '#abcdef' };
  const groups = await shifts.batchCreate([shift, shift]);
  const items = await schedules.batchCreate(groups.map((group, index) => ({
    ...day, shiftId: group.id, personId: staff[index].id, date: '2028-02-29',
  })));
  const file = await excelExportService.exportMonthlySchedule(month, groups, staff, items);
  const workbook = new Workbook();
  await workbook.xlsx.load(await file.arrayBuffer());
  const sheet = workbook.worksheets[0];
  expect(sheet.rowCount).toBe(30);
  expect(sheet.getCell('A30').value).toBe('02-29');
  expect(sheet.getCell('C30').value).toBe(person.name);
  expect(sheet.getCell('G30').value).toBe('小李');
}, 20000);
