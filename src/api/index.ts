import { toRaw } from 'vue';
import type {
  ExtraRestConfig,
  HolidayRegion,
  Person,
  PersonWithStatistics,
  Schedule,
  ScheduleUndoEntry,
  Shift,
  CreateData,
  UpdateData,
} from '@/types'
import type {
  EffectiveHolidayEntry,
  HolidayManagementSummary,
  HolidayYearStats,
} from '@/services/holidayService'
import type {
  ExportConfigPayload,
  ImportedConfigData,
} from '@/services/configTransfer'

type ImportOptions = {
  importArchivedPeople: boolean
  replaceAllBeforeImport: boolean
}

type MoveScheduleToCellParams = {
  personId: string
  sourceDate: string
  sourceShiftId: string
  targetDate: string
  targetShiftId: string
  month: string
  targetIndex: number
}

type TransferCellSchedulesParams = {
  sourceDate: string
  sourceShiftId: string
  targetDate: string
  targetShiftId: string
  month: string
  schedules: Schedule[]
  mode: 'copy' | 'move'
}

type MoveScheduleToCellResult = {
  movedSchedule: Schedule
  updatedSchedules: Schedule[]
  deletedIds: string[]
}

type TransferCellSchedulesResult = {
  createdCount: number
  conflictCount: number
  skippedPersonIds: string[]
  createdSchedules: Schedule[]
  updatedSchedules: Schedule[]
  deletedIds: string[]
}

type AssignShiftResult = {
  outcome: 'created' | 'same-shift'
  schedule?: Schedule
}

function getElectronAPI() {
  const api = window.electronAPI
  if (!api?.isElectron || typeof api.invokeAppAction !== 'function') {
    throw new Error('请在桌面端运行')
  }
  return api
}

// IPC 无法克隆 Vue 代理。普通参数对象里也可能嵌套响应式数组（例如整格拖拽）。
function toIpcArgument(value: unknown): unknown {
  const raw = toRaw(value);
  if (Array.isArray(raw)) return raw.map(toIpcArgument);
  if (raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype) {
    return Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, toIpcArgument(item)]));
  }
  return raw;
}

export function invokeApp<T>(action: string, ...args: unknown[]): Promise<T> {
  return getElectronAPI().invokeAppAction<T>(action, ...args.map(toIpcArgument));
}

export const repositories = {
  people: {
    getAll: () => invokeApp<Person[]>('people.getAll'),
    getAllIncludingArchived: () => invokeApp<Person[]>('people.getAllIncludingArchived'),
    getById: async (id: string) => {
      const people = await invokeApp<Person[]>('people.getAllIncludingArchived')
      return people.find((person) => person.id === id) || null
    },
    getAllWithStatistics: (month: string) =>
      invokeApp<PersonWithStatistics[]>('people.getAllWithStatistics', month),
    getNextColor: () => invokeApp<string>('people.getNextColor'),
    hasScheduleRecords: (personId: string) =>
      invokeApp<boolean>('people.hasScheduleRecords', personId),
    isNameExists: (name: string, excludeId?: string) =>
      invokeApp<boolean>('people.isNameExists', name, excludeId),
    create: (data: CreateData<Person>) => invokeApp<Person>('people.create', data),
    update: (id: string, data: UpdateData<Person>) =>
      invokeApp<Person>('people.update', id, data),
    delete: (id: string) => invokeApp<boolean>('people.delete', id),
    batchCreate: async (items: CreateData<Person>[]) => {
      const results: Person[] = []
      for (const item of items) {
        results.push(await invokeApp<Person>('people.create', item))
      }
      return results
    },
    batchUpdate: (updates: { id: string; data: UpdateData<Person> }[]) =>
      invokeApp<Person[]>('people.batchUpdate', updates),
    batchDelete: async (ids: string[]) => {
      for (const id of ids) {
        await invokeApp<boolean>('people.delete', id)
      }
      return true
    },
  },
  shifts: {
    getAll: () => invokeApp<Shift[]>('shifts.getAll'),
    getAllIncludingArchived: () => invokeApp<Shift[]>('shifts.getAllIncludingArchived'),
    getById: async (id: string) => {
      const shifts = await invokeApp<Shift[]>('shifts.getAllIncludingArchived')
      return shifts.find((shift) => shift.id === id) || null
    },
    getDefaultShifts: async () =>
      (await invokeApp<Shift[]>('shifts.getAll')).filter((shift) => shift.isRest),
    getCustomShifts: async () =>
      (await invokeApp<Shift[]>('shifts.getAll')).filter((shift) => !shift.isRest),
    hasScheduleRecords: (shiftId: string) =>
      invokeApp<boolean>('shifts.hasScheduleRecords', shiftId),
    isNameExists: (name: string, excludeId?: string) =>
      invokeApp<boolean>('shifts.isNameExists', name, excludeId),
    create: (data: CreateData<Shift>) => invokeApp<Shift>('shifts.create', data),
    update: (id: string, data: UpdateData<Shift>) =>
      invokeApp<Shift>('shifts.update', id, data),
    delete: (id: string) => invokeApp<boolean>('shifts.delete', id),
    batchCreate: async (items: CreateData<Shift>[]) => {
      const results: Shift[] = []
      for (const item of items) {
        results.push(await invokeApp<Shift>('shifts.create', item))
      }
      return results
    },
    batchUpdate: (updates: { id: string; data: UpdateData<Shift> }[]) =>
      invokeApp<Shift[]>('shifts.batchUpdate', updates),
    batchDelete: async (ids: string[]) => {
      for (const id of ids) {
        await invokeApp<boolean>('shifts.delete', id)
      }
      return true
    },
  },
  schedules: {
    getAll: () => invokeApp<Schedule[]>('schedules.getAll'),
    getById: async (id: string) => {
      const schedules = await invokeApp<Schedule[]>('schedules.getAll')
      return schedules.find((schedule) => schedule.id === id) || null
    },
    getByDate: (date: string) => invokeApp<Schedule[]>('schedules.getByDate', date),
    getByMonth: (month: string) => invokeApp<Schedule[]>('schedules.getByMonth', month),
    getByPersonAndMonth: (personId: string, month: string) =>
      invokeApp<Schedule[]>('schedules.getByPersonAndMonth', personId, month),
    getByPersonAndDate: (personId: string, date: string) =>
      invokeApp<Schedule | null>('schedules.getByPersonAndDate', personId, date),
    getAllByPersonAndDate: (personId: string, date: string) =>
      invokeApp<Schedule[]>('schedules.getAllByPersonAndDate', personId, date),
    getByShift: async (shiftId: string) =>
      (await invokeApp<Schedule[]>('schedules.getAll')).filter((schedule) => schedule.shiftId === shiftId),
    create: (data: CreateData<Schedule>) => invokeApp<Schedule>('schedules.create', data),
    update: (id: string, data: UpdateData<Schedule>) =>
      invokeApp<Schedule>('schedules.update', id, data),
    delete: (id: string) => invokeApp<boolean>('schedules.delete', id),
    deleteByPerson: async (personId: string) => {
      const schedules = (await invokeApp<Schedule[]>('schedules.getAll')).filter((schedule) => schedule.personId === personId)
      for (const schedule of schedules) await invokeApp<boolean>('schedules.delete', schedule.id)
      return schedules.length
    },
    deleteByShift: async (shiftId: string) => {
      const schedules = (await invokeApp<Schedule[]>('schedules.getAll')).filter((schedule) => schedule.shiftId === shiftId)
      for (const schedule of schedules) await invokeApp<boolean>('schedules.delete', schedule.id)
      return schedules.length
    },
    deleteByDate: async (date: string) => {
      const schedules = await invokeApp<Schedule[]>('schedules.getByDate', date)
      for (const schedule of schedules) await invokeApp<boolean>('schedules.delete', schedule.id)
      return schedules.length
    },
    batchCreate: async (items: CreateData<Schedule>[]) => {
      return invokeApp<Schedule[]>('schedules.batchCreate', items)
    },
    batchUpdate: (updates: { id: string; data: UpdateData<Schedule> }[]) =>
      invokeApp<Schedule[]>('schedules.batchUpdate', updates),
    batchDelete: async (ids: string[]) => {
      for (const id of ids) await invokeApp<boolean>('schedules.delete', id)
      return true
    },
  },
  extraRestConfigs: {
    getAll: () => invokeApp<ExtraRestConfig[]>('extraRestConfigs.getAll'),
    getById: async (id: string) => {
      const configs = await invokeApp<ExtraRestConfig[]>('extraRestConfigs.getAll')
      return configs.find((config) => config.id === id) || null
    },
    getByYear: (year: number) => invokeApp<ExtraRestConfig[]>('extraRestConfigs.getByYear', year),
    getByYearAndMonth: (year: number, month: number) =>
      invokeApp<ExtraRestConfig | null>('extraRestConfigs.getByYearAndMonth', year, month),
    create: (data: CreateData<ExtraRestConfig>) =>
      invokeApp<ExtraRestConfig>('extraRestConfigs.create', data),
    update: (id: string, data: UpdateData<ExtraRestConfig>) =>
      invokeApp<ExtraRestConfig>('extraRestConfigs.update', id, data),
    batchUpsert: (configs: CreateData<ExtraRestConfig>[]) =>
      invokeApp<ExtraRestConfig[]>('extraRestConfigs.batchUpsert', configs),
  },
}

export const scheduleService = {
  getUndo: (month: string) => invokeApp<ScheduleUndoEntry | null>('schedule.getUndo', month),
  getRedo: (month: string) => invokeApp<ScheduleUndoEntry | null>('schedule.getRedo', month),
  undo: (month: string, id: string) => invokeApp<void>('schedule.undo', month, id),
  redo: (month: string, id: string) => invokeApp<void>('schedule.redo', month, id),
  assignShiftToPerson: (params: { personId: string; shiftId: string; date: string }) =>
    invokeApp<AssignShiftResult>('schedule.assignShift', params),
  appendScheduleToCell: (params: { personId: string; shiftId: string; date: string; month: string }) =>
    invokeApp<Schedule>('schedule.appendToCell', params),
  insertScheduleIntoCell: (params: { personId: string; shiftId: string; date: string; month: string; targetIndex: number }) =>
    invokeApp<{ created: Schedule; updated: Schedule[] }>('schedule.insertIntoCell', params),
  reorderSchedulesInCell: (params: { personId: string; date: string; shiftId: string; targetIndex: number; schedules: Schedule[] }) =>
    invokeApp<Schedule[] | null>('schedule.reorderCell', params),
  moveScheduleToCell: (params: MoveScheduleToCellParams) =>
    invokeApp<MoveScheduleToCellResult>('schedule.moveToCell', params),
  transferCellSchedules: (params: TransferCellSchedulesParams) =>
    invokeApp<TransferCellSchedulesResult>('schedule.transferCell', params),
  removeScheduleByIdentity: (personId: string, date: string, shiftId: string) =>
    invokeApp<Schedule | null>('schedule.removeByIdentity', personId, date, shiftId),
  clearMonthSchedules: (month: string) => invokeApp<number>('schedule.clearMonth', month),
  clearPersonMonthSchedules: (personId: string, month: string) =>
    invokeApp<number>('schedule.clearPersonMonth', personId, month),
}

export const holidayService = {
  ensureBuiltinHolidays: () => invokeApp<void>('holidays.ensureBuiltin'),
  restoreBuiltinHolidays: () => invokeApp<void>('holidays.restoreBuiltin'),
  getEffectiveMonthDateMap: async (region: HolidayRegion, yearMonth: string) => {
    const entries = await invokeApp<Array<[string, EffectiveHolidayEntry]>>(
      'holidays.getEffectiveMonthDateMap',
      region,
      yearMonth
    )
    return new Map(entries)
  },
  importHolidayJson: (payload: unknown) =>
    invokeApp<{ year: number; count: number }>('holidays.importJson', payload),
  syncYearFromRemote: (year: number) =>
    invokeApp<{ year: number; count: number; url: string }>('holidays.syncYearFromRemote', year),
  getManagementSummary: () =>
    invokeApp<HolidayManagementSummary>('holidays.getManagementSummary'),
  getYearStats: (region: HolidayRegion, year: number) =>
    invokeApp<HolidayYearStats>('holidays.getYearStats', region, year),
  clearRemoteData: () => invokeApp<void>('holidays.clearRemote'),
  clearManualImportData: () => invokeApp<void>('holidays.clearManualImport'),
}

export function initializeSystem() {
  return invokeApp<void>('holidays.ensureBuiltin')
}

export function exportConfiguration(
  includeSchedules: boolean,
  includeDeletedPeople = false
): Promise<ExportConfigPayload> {
  return invokeApp<ExportConfigPayload>('config.export', includeSchedules, includeDeletedPeople)
}

export function importConfiguration(data: ImportedConfigData, options: ImportOptions): Promise<void> {
  return invokeApp<void>('config.import', data, options)
}

export function reinitializeSystem(options: { resetPassword?: boolean } = {}) {
  return invokeApp<{ success: boolean }>('config.reinitialize', options)
}

export const settingsService = {
  getSettings: () => invokeApp<Record<string, unknown>>('settings.get'),
  updateSettings: (partial: Record<string, unknown>) =>
    invokeApp<Record<string, unknown>>('settings.update', partial),
}

export const systemService = {
  exportLog() {
    return getElectronAPI().exportLog()
  },
  async checkForUpdates() {
    const currentVersion = await getElectronAPI().getVersion()
    return invokeApp<{
      currentVersion: string
      latestVersion: string
      hasUpdate: boolean
      releaseDate: string
      releaseNotes: string
      releaseUrl: string
      downloadUrl: string
      assetName: string
      assetSize: number
    }>('system.checkForUpdates', currentVersion)
  },
  openExternal(url: string) {
    return getElectronAPI().openExternal(url)
  },
}
