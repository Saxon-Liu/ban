import { expect, test } from 'vitest';
import {
  assertImportPayload, checkImportFileSize, getImportMultiShiftCount, ImportValidationError, normalizeImportedShifts, validateImportData,
} from '@/services/configTransfer';
import legacyMinimal from '../fixtures/config-import/legacy-v1-minimal.json';
import legacyWithSchedules from '../fixtures/config-import/legacy-v1-with-schedules.json';
import legacyArchivedPerson from '../fixtures/config-import/legacy-v1-archived-person.json';
import legacyMissingPerson from '../fixtures/config-import/legacy-v1-missing-person.json';
import legacyMissingShift from '../fixtures/config-import/legacy-v1-missing-shift.json';
import legacyRestShift from '../fixtures/config-import/legacy-v1-legacy-rest-shift.json';

const person = { id: 'p1', name: '李一' };
const shift = { id: 's1', name: '早班' };
const entry = { id: 'a', personId: person.id, shiftId: shift.id, date: '2028-02-29' };
const config = { people: [person], shifts: [shift] };

const legacyFixtures = [
  ['仅人员和班次', legacyMinimal],
  ['包含排班和补休配置', legacyWithSchedules],
  ['包含已删除人员', legacyArchivedPerson],
  ['排班引用缺失人员', legacyMissingPerson],
  ['排班引用缺失班次', legacyMissingShift],
  ['旧休息班次 ID', legacyRestShift],
] as const;

test('备份大小允许恰好 10 MB，再增加一个字节时提示文件过大', () => {
  const size = 10 * 1024 * 1024;
  expect(() => checkImportFileSize({ size } as File)).not.toThrow();
  expect(() => checkImportFileSize({ size: size + 1 } as File)).toThrow('文件过大');
});

test.each([null, {}, { data: {} }, { data: { ...config, schedules: {} } }])('拒绝错误的配置结构 %j', (payload) => {
  expect(() => assertImportPayload(payload)).toThrow('无效的配置文件格式');
});

test('旧备份缺失人员与班次时按编号补齐归档记录', () => {
  const { data, repairs } = validateImportData({ people: [], shifts: [], schedules: [entry] });
  expect(data.people).toMatchObject([{ id: person.id, archivedAt: expect.any(Date) }]);
  expect(data.shifts).toMatchObject([{ id: shift.id, archivedAt: expect.any(Date) }]);
  expect(repairs).toHaveLength(2);
});

test('旧休息班编号统一后同格保留最后一条，不同班次按人日统计冲突', () => {
  const legacy = { ...shift, isRest: true };
  const another = { ...legacy, id: 's2' };
  const latest = { ...entry, id: 'b', shiftId: another.id };
  const { data } = validateImportData({ people: [person], shifts: [legacy, another], schedules: [entry, latest] });
  expect(data.schedules).toEqual([latest]);
  expect(getImportMultiShiftCount(data)).toBe(0);
  expect(getImportMultiShiftCount({ ...data, schedules: [latest, { ...entry, shiftId: 'night' }] })).toBe(1);
});

test.each(legacyFixtures)('旧版 JSON 样本可通过结构校验：%s', (_name, payload) => {
  expect(() => assertImportPayload(payload)).not.toThrow();
  expect(payload.version).toBe('1.0');
  expect(payload.timestamp).toMatch(/Z$/);
});

test('旧版最小样本可以省略排班和补休配置', () => {
  assertImportPayload(legacyMinimal);
  const prepared = validateImportData(legacyMinimal.data);

  expect(prepared.data.people).toHaveLength(1);
  expect(prepared.data.shifts).toHaveLength(2);
  expect(prepared.data.extraRestConfigs).toEqual([]);
  expect(prepared.data.schedules).toBeUndefined();
  expect(prepared.repairs).toEqual([]);
});

test('旧版完整样本保留排班和补休配置，并统一旧休息班次', () => {
  assertImportPayload(legacyWithSchedules);
  const prepared = validateImportData(legacyWithSchedules.data);
  const normalized = normalizeImportedShifts(prepared.data.shifts);

  expect(prepared.data.people).toHaveLength(2);
  expect(prepared.data.schedules).toHaveLength(2);
  expect(prepared.data.extraRestConfigs).toMatchObject([
    { year: 2025, month: 2, extraRestDays: 2 },
  ]);
  expect(normalized.shifts).toHaveLength(2);
  expect(normalized.shiftIdMap.get('legacy-rest-101')).toBe('shift-default-rest');
  expect(prepared.repairs).toEqual([]);
});

test('旧版删除人员样本保留删除状态和历史排班引用', () => {
  assertImportPayload(legacyArchivedPerson);
  const prepared = validateImportData(legacyArchivedPerson.data);
  const archived = prepared.data.people.find((item) => item.id === 'legacy-person-archived');

  expect(archived?.archivedAt).toBe('2025-03-05T08:00:00.000Z');
  expect(prepared.data.schedules).toHaveLength(2);
});

test('旧版缺失人员和缺失班次样本会生成可追溯的占位记录', () => {
  assertImportPayload(legacyMissingPerson);
  const missingPerson = validateImportData(legacyMissingPerson.data);
  expect(missingPerson.data.people).toMatchObject([
    { id: 'legacy-person-missing', archivedAt: expect.any(Date), __generatedPlaceholder: true },
  ]);
  expect(missingPerson.data.schedules).toHaveLength(1);
  expect(missingPerson.repairs).toEqual(['检测到 1 个排班引用缺失人员，已自动补全为已删除占位人员']);

  assertImportPayload(legacyMissingShift);
  const missingShift = validateImportData(legacyMissingShift.data);
  expect(missingShift.data.shifts).toMatchObject([
    { id: 'legacy-shift-missing', archivedAt: expect.any(Date), __generatedPlaceholder: true },
  ]);
  expect(missingShift.data.schedules).toHaveLength(1);
  expect(missingShift.repairs).toEqual(['检测到 1 个排班引用缺失班次，已自动补全为占位班次']);
});

test('旧版多个休息班次 ID 映射后按同一排班槽位保留最后记录', () => {
  assertImportPayload(legacyRestShift);
  const prepared = validateImportData(legacyRestShift.data);
  const normalized = normalizeImportedShifts(prepared.data.shifts);

  expect(normalized.shifts).toHaveLength(1);
  expect(normalized.shifts[0].id).toBe('shift-default-rest');
  expect(prepared.data.schedules).toMatchObject([
    { id: 'legacy-rest-schedule-latest', shiftId: 'legacy-rest-b' },
  ]);
  expect(getImportMultiShiftCount(prepared.data)).toBe(0);
});

test('校验一次汇总人员的非法姓名、颜色、月休和重复编号', () => {
  const invalid = { ...person, color: 'red', name: '  ', baseRestDays: -1 };
  try {
    validateImportData({ ...config, people: [person, invalid] });
    expect.fail('非法人员应被拒绝');
  } catch (error) {
    expect(error).toBeInstanceOf(ImportValidationError);
    expect((error as ImportValidationError).errors.map(e => e.field)).toEqual(['id', 'name', 'color', 'baseRestDays']);
  }
});

test.each(['2027-02-29', '2028-04-31', '2028-00-01', '2028-13-01'])('禁止导入不存在的日期 %s', (date) => {
  expect(() => validateImportData({ ...config, schedules: [{ ...entry, date }] })).toThrow(ImportValidationError);
});

test('拒绝排班日期和统计月份不一致的记录', () => {
  expect(() => validateImportData({ ...config, schedules: [{ ...entry, month: '2028-03' }] })).toThrow(ImportValidationError);
});

test.each([-1, 1.5, 32])('禁止导入无效的额外休息天数 %s', (extraRestDays) => {
  const extraRestConfigs = [{ id: 'r', year: 2028, month: 2, extraRestDays }];
  expect(() => validateImportData({ ...config, extraRestConfigs })).toThrow(ImportValidationError);
});
