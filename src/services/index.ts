/**
 * 服务模块导出
 * 统一导出所有服务相关的内容
 */

export {
  exportConfiguration,
  holidayService,
  importConfiguration,
  initializeSystem,
  reinitializeSystem,
  scheduleService,
  settingsService,
  systemService,
} from '@/api'
export {
  assertImportPayload,
  checkImportFileSize,
  ImportValidationError,
  getImportMultiShiftCount,
  normalizeImportedShifts,
  prepareImportData,
  validateImportData,
} from './configTransfer'
export type { ImportedConfigData, ValidationError } from './configTransfer'
export { ExcelExportService, excelExportService } from './excelExport'
export type {
  EffectiveHolidayEntry,
  HolidayManagementSummary,
  HolidayYearStats,
} from './holidayService'
export {
  buildPersonStatistics,
  getRestShiftId,
  getScheduleCellKey,
  getViewedScheduleMonth,
} from './scheduleStatistics'
export { DEFAULT_SCHEDULE_RULE_OVERRIDES, evaluateScheduleRules, SCHEDULE_RULES } from '../../shared/scheduleRules'
export type { ScheduleRuleFinding, ScheduleRuleId, ScheduleRuleOverrides } from '../../shared/scheduleRules'
