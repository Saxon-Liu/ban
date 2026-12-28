import { reactive } from 'vue';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { repositories, scheduleService, settingsService, systemService } from '@/api';

const invoke = vi.fn(async (action: string, ...args: unknown[]) => structuredClone({ action, args }));
const exportLog = vi.fn(async (): Promise<ElectronExportLogResult> => ({
  success: true,
  filePath: 'C:/temp/ban.log',
  files: ['app.log'],
}));

beforeEach(() => {
  vi.stubGlobal('window', {
    electronAPI: {
      isElectron: true,
      invokeAppAction: invoke,
      exportLog,
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockClear();
  exportLog.mockClear();
});

test('人员表单在新增和编辑时可以结构化克隆，保留零天月休', async () => {
  const form = reactive({ name: '小李', color: '#abcdef', baseRestDays: 0 });
  const saved = await repositories.people.create(form);
  form.name = '小张';
  expect(saved).toEqual({ action: 'people.create', args: [{ ...form, name: '小李' }] });
  expect(await repositories.people.update('p1', form)).toEqual({ action: 'people.update', args: ['p1', { ...form }] });
});

test('班次批量排序里的嵌套代理可传输，false 和未定义字段保持原值', async () => {
  const data = reactive({ order: 2, isRest: false, archivedAt: undefined });
  const updates = [{ id: 's1', data }];
  expect(await repositories.shifts.batchUpdate(updates)).toStrictEqual({ action: 'shifts.batchUpdate', args: [updates] });
});

test('拖拽排序和整格复制可传输嵌套的响应式排班数组和日期', async () => {
  const date = '2028-02-29';
  const cell = { personId: 'p1', shiftId: 's1', date };
  const schedules = reactive([{ ...cell, id: 'a', month: '2028-02', createdAt: new Date(), updatedAt: new Date() }]);
  const reorder = { ...cell, targetIndex: 1, schedules };
  expect(await scheduleService.reorderSchedulesInCell(reorder)).toStrictEqual({ action: 'schedule.reorderCell', args: [reorder] });
  const transfer = {
    sourceDate: date, sourceShiftId: 's1', targetDate: '2028-02-28', targetShiftId: 's2',
    month: '2028-02', mode: 'copy' as const, schedules,
  };
  expect(await scheduleService.transferCellSchedules(transfer)).toStrictEqual({ action: 'schedule.transferCell', args: [transfer] });
});

test('主进程的异常能返回提交方，写入失败时不会自动重试', async () => {
  invoke.mockRejectedValueOnce(new Error('写入失败'));
  await expect(settingsService.updateSettings({ fontSize: 14 })).rejects.toThrow('写入失败');
  expect(invoke).toHaveBeenCalledTimes(1);
});

test('日志导出 API 保留主进程返回结果', async () => {
  await expect(systemService.exportLog()).resolves.toEqual({
    success: true,
    filePath: 'C:/temp/ban.log',
    files: ['app.log'],
  });
  expect(exportLog).toHaveBeenCalledTimes(1);
});

test('日志为空时日志导出 API 保留 no-logs 状态', async () => {
  exportLog.mockResolvedValueOnce({ success: false, reason: 'no-logs' });
  await expect(systemService.exportLog()).resolves.toEqual({ success: false, reason: 'no-logs' });
});
