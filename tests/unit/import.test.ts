import { expect, test } from 'vitest';
import {
  assertImportPayload, checkImportFileSize, getImportMultiShiftCount, ImportValidationError, validateImportData,
} from '@/services/configTransfer';

const person = { id: 'p1', name: '李一' };
const shift = { id: 's1', name: '早班' };
const entry = { id: 'a', personId: person.id, shiftId: shift.id, date: '2028-02-29' };
const config = { people: [person], shifts: [shift] };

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
