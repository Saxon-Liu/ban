import { expect, test } from 'vitest';
import { evaluateScheduleRules, hasScheduleOnDate } from '../../shared/scheduleRules';
import { buildPersonStatistics } from '@/services/scheduleStatistics';
import { getMonthDates, getNextMonth, getPreviousMonth } from '@/utils/date';

const timestamps = { createdAt: new Date(), updatedAt: new Date() };
const person = { id: 'p', name: '小李', color: '#abcdef', baseRestDays: 0, ...timestamps };
const month = '2028-02';
const first = { id: 'a', personId: person.id, shiftId: 'early', date: '2028-02-01', month, ...timestamps };
const rest = { ...first, id: 'b', shiftId: 'rest' };

test('闰月排班检查忽略已归档人员和其他月份，并按人按天统计不同班次', () => {
  const findings = evaluateScheduleRules({
    month, people: [person, { ...person, id: 'old', archivedAt: new Date() }], shifts: [],
    schedules: [first, rest, { ...rest, id: 'c' }, { ...first, date: '2028-01-31', month: '2028-01' }],
  });
  expect(findings).toHaveLength(29);
  expect(findings[0]).toMatchObject({ ruleId: 'multiple-shifts-per-day', severity: 'error', shiftIds: ['early', 'rest'] });
  expect(findings.slice(1).map(item => item.date)).toEqual(getMonthDates(month).slice(1).map(item => item.date));
  expect(findings[28]).toMatchObject({ ruleId: 'missing-schedule', date: '2028-02-29', personId: person.id });
});

test('停用漏排并将同日多班调整为警告', () => {
  const findings = evaluateScheduleRules({ month, people: [person], shifts: [], schedules: [first, rest] }, {
    'missing-schedule': { enabled: false }, 'multiple-shifts-per-day': { severity: 'warning' },
  });
  expect(findings).toMatchObject([{ severity: 'warning', ruleId: 'multiple-shifts-per-day' }]);
});

test('同日换班排除被移动的记录，仍检查该人员的其他排班', () => {
  expect(hasScheduleOnDate([first], person.id, first.date, first.id)).toBe(false);
  expect(hasScheduleOnDate([first, rest], person.id, first.date, first.id)).toBe(true);
  expect(hasScheduleOnDate([first], 'other', first.date)).toBe(false);
});

test.each([0, 1, 2])('月休只扣本人本月休息班，额外休息 %i 天', (extraRestDays) => {
  const stats = buildPersonStatistics({
    month, person, restShiftId: 'rest', extraRestDays,
    schedules: [first, rest, { ...rest, personId: 'other' }, { ...rest, month: '2028-03' }],
  });
  expect(stats).toMatchObject({ scheduledRestDays: 1, remainingRestDays: extraRestDays - 1, isOverRest: extraRestDays === 0 });
});

test('月份跨年和非闰年二月边界', () => {
  expect(getNextMonth('2027-12')).toBe('2028-01');
  expect(getPreviousMonth('2028-01')).toBe('2027-12');
  expect(getMonthDates('2027-02')).toHaveLength(28);
});
