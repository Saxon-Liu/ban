import type { ExtraRestConfig, Person, Schedule, Shift } from '../types';
import { DEFAULT_SHIFTS } from '../utils/constants';
import { isCalendarDate } from '../../shared/calendarDate';

export interface SerializedScheduleRecord extends Omit<Schedule, 'createdAt' | 'updatedAt'> {
  createdAt: string
  updatedAt: string
}

export interface ExportConfigData {
  people: Person[]
  shifts: Shift[]
  extraRestConfigs: ExtraRestConfig[]
  schedules?: SerializedScheduleRecord[]
}

export interface ExportConfigPayload {
  version: string
  timestamp: string
  data: ExportConfigData
}

interface ImportedPersonRecord extends Partial<Person> {
  id: string
  name: string
  __generatedPlaceholder?: boolean
}

interface ImportedShiftRecord extends Partial<Shift> {
  id: string
  name: string
  __generatedPlaceholder?: boolean
}

interface ImportedExtraRestConfigRecord extends Partial<ExtraRestConfig> {
  id: string
  year: number
  month: number
}

export interface ImportedScheduleRecord extends Partial<Schedule> {
  id: string
  personId: string
  shiftId: string
  date: string
}

export interface ImportedConfigData {
  people: ImportedPersonRecord[]
  shifts: ImportedShiftRecord[]
  extraRestConfigs?: ImportedExtraRestConfigRecord[]
  schedules?: ImportedScheduleRecord[]
}

export interface ImportPreparationResult {
  data: ImportedConfigData
  repairs: string[]
}

const IMPORT_PLACEHOLDER_PERSON_PREFIX = '导入补全人员'
const IMPORT_PLACEHOLDER_SHIFT_PREFIX = '导入补全班次'
const IMPORT_PLACEHOLDER_COLOR = '#909399'
const COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/
const MAX_FILE_SIZE = 10 * 1024 * 1024

function parseTimestamp(value: unknown): Date {
  if (value instanceof Date) return value
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return new Date()
}

function createImportedPlaceholderPerson(id: string, index: number): ImportedPersonRecord {
  const timestamp = new Date()
  return {
    id,
    name: `${IMPORT_PLACEHOLDER_PERSON_PREFIX}${index}`,
    color: IMPORT_PLACEHOLDER_COLOR,
    baseRestDays: 0,
    order: Number.MAX_SAFE_INTEGER - index,
    archivedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    __generatedPlaceholder: true,
  }
}

function createImportedPlaceholderShift(id: string, index: number): ImportedShiftRecord {
  const timestamp = new Date()
  return {
    id,
    name: `${IMPORT_PLACEHOLDER_SHIFT_PREFIX}${index}`,
    color: IMPORT_PLACEHOLDER_COLOR,
    isRest: false,
    order: Number.MAX_SAFE_INTEGER - index,
    archivedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    __generatedPlaceholder: true,
  }
}

export function prepareImportData(data: ImportedConfigData): ImportPreparationResult {
  const normalizedPeople = [...data.people]
  const normalizedShifts = [...data.shifts]
  const normalizedExtraRestConfigs = [...(data.extraRestConfigs || [])]
  const normalizedSchedules = [...(data.schedules || [])]
  const repairs: string[] = []

  const personIds = new Set(normalizedPeople.map((person) => person.id).filter(Boolean))
  const shiftIds = new Set(normalizedShifts.map((shift) => shift.id).filter(Boolean))
  const missingPersonIds: string[] = []
  const missingShiftIds: string[] = []

  for (const schedule of normalizedSchedules) {
    if (schedule.personId && !personIds.has(schedule.personId)) {
      personIds.add(schedule.personId)
      missingPersonIds.push(schedule.personId)
    }
    if (schedule.shiftId && !shiftIds.has(schedule.shiftId)) {
      shiftIds.add(schedule.shiftId)
      missingShiftIds.push(schedule.shiftId)
    }
  }

  missingPersonIds.forEach((id, index) => {
    normalizedPeople.push(createImportedPlaceholderPerson(id, index + 1))
  })
  missingShiftIds.forEach((id, index) => {
    normalizedShifts.push(createImportedPlaceholderShift(id, index + 1))
  })

  if (missingPersonIds.length > 0) {
    repairs.push(`检测到 ${missingPersonIds.length} 个排班引用缺失人员，已自动补全为已删除占位人员`)
  }
  if (missingShiftIds.length > 0) {
    repairs.push(`检测到 ${missingShiftIds.length} 个排班引用缺失班次，已自动补全为占位班次`)
  }

  const { shiftIdMap } = normalizeImportedShifts(normalizedShifts)
  const getNormalizedSlotKey = (schedule: ImportedScheduleRecord) => {
    const mappedShiftId = shiftIdMap.get(schedule.shiftId) || schedule.shiftId
    return `${schedule.personId}::${schedule.date}::${mappedShiftId}`
  }
  const schedulesBySlot = new Map<string, ImportedScheduleRecord>()
  let duplicateSlotCount = 0
  for (const schedule of normalizedSchedules) {
    if (!schedule.personId || !schedule.shiftId || !schedule.date) continue
    const key = getNormalizedSlotKey(schedule)
    if (schedulesBySlot.has(key)) duplicateSlotCount += 1
    schedulesBySlot.set(key, schedule)
  }
  if (duplicateSlotCount > 0) {
    repairs.push(`检测到 ${duplicateSlotCount} 条相同人员、日期和班次的重复记录，导入时保留最后一条`)
  }
  const deduplicatedSchedules = duplicateSlotCount > 0
    ? normalizedSchedules.filter((schedule) => {
        if (!schedule.personId || !schedule.shiftId || !schedule.date) return true
        return schedulesBySlot.get(getNormalizedSlotKey(schedule)) === schedule
      })
    : normalizedSchedules

  return {
    data: {
      people: normalizedPeople,
      shifts: normalizedShifts,
      extraRestConfigs: normalizedExtraRestConfigs,
      schedules: data.schedules ? deduplicatedSchedules : undefined,
    },
    repairs,
  }
}

/** Count person/date pairs assigned to more than one distinct shift in an import file. */
export function getImportMultiShiftCount(data: ImportedConfigData): number {
  const shiftMap = normalizeImportedShifts(data.shifts).shiftIdMap
  const grouped = new Map<string, Set<string>>()
  for (const schedule of data.schedules || []) {
    if (!schedule.personId || !schedule.date || !schedule.shiftId) continue
    const key = `${schedule.personId}::${schedule.date}`
    const group = grouped.get(key) || new Set<string>()
    group.add(shiftMap.get(schedule.shiftId) || schedule.shiftId)
    grouped.set(key, group)
  }
  return [...grouped.values()].filter((shiftIds) => shiftIds.size > 1).length
}

export function normalizeImportedShifts(shifts: ImportedShiftRecord[] = []) {
  const defaultRestShift = DEFAULT_SHIFTS.find((shift) => shift.isRest)
  const dedupMap = new Map<string, Shift>()
  const shiftIdMap = new Map<string, string>()

  for (const shift of shifts) {
    const normalized: Shift = {
      id: shift.id,
      name: shift.name,
      color: shift.color || '#409EFF',
      isRest: Boolean(shift.isRest),
      order: typeof shift.order === 'number' ? shift.order : undefined,
      archivedAt: shift.archivedAt ? parseTimestamp(shift.archivedAt) : null,
      createdAt: parseTimestamp(shift.createdAt),
      updatedAt: parseTimestamp(shift.updatedAt),
    }

    if (shift.isRest && defaultRestShift) {
      shiftIdMap.set(shift.id, defaultRestShift.id)
      normalized.id = defaultRestShift.id
      normalized.name = shift.name || defaultRestShift.name
      normalized.color = shift.color || defaultRestShift.color
      normalized.isRest = true
    } else {
      shiftIdMap.set(shift.id, shift.id)
    }

    const previous = dedupMap.get(normalized.id)
    dedupMap.set(normalized.id, previous ? { ...previous, ...normalized } : normalized)
  }

  return {
    shifts: Array.from(dedupMap.values()),
    shiftIdMap,
  }
}

export function assertImportPayload(payload: unknown): asserts payload is { data: ImportedConfigData } {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('data' in payload) ||
    !payload.data ||
    typeof payload.data !== 'object'
  ) {
    throw new Error('无效的配置文件格式')
  }

  const data = payload.data as Partial<ImportedConfigData>
  const lists = [data.people, data.shifts, data.schedules ?? [], data.extraRestConfigs ?? []];
  if (lists.some(list => !Array.isArray(list) || list.some(item => !item || typeof item !== 'object' || Array.isArray(item)))) {
    throw new Error('无效的配置文件格式')
  }
}

export interface ValidationError {
  category: string
  index: number
  field: string
  message: string
}

export class ImportValidationError extends Error {
  errors: ValidationError[]

  constructor(errors: ValidationError[]) {
    const visible = errors.slice(0, 5)
    const suffix = errors.length > 5 ? `\n... 及其他 ${errors.length - 5} 条错误` : ''
    super(visible.map(e => `${e.category}[${e.index}] ${e.field}: ${e.message}`).join('\n') + suffix)
    this.name = 'ImportValidationError'
    this.errors = errors
  }
}

export function validateImportData(data: ImportedConfigData): ImportPreparationResult {
  const prepared = prepareImportData(data)
  const normalizedData = prepared.data
  const errors: ValidationError[] = []
  const seenPersonIds = new Set<string>()
  const seenShiftIds = new Set<string>()
  const seenScheduleIds = new Set<string>()

  normalizedData.people.forEach((person, index) => {
    if (!person.id || typeof person.id !== 'string') {
      errors.push({ category: '人员', index: index + 1, field: 'id', message: 'id 不能为空' })
    } else if (seenPersonIds.has(person.id)) {
      errors.push({ category: '人员', index: index + 1, field: 'id', message: `id "${person.id}" 重复` })
    } else {
      seenPersonIds.add(person.id)
    }
    if (!person.name || typeof person.name !== 'string' || person.name.trim().length === 0) {
      errors.push({ category: '人员', index: index + 1, field: 'name', message: '姓名不能为空' })
    } else if (person.name.length > 20) {
      errors.push({ category: '人员', index: index + 1, field: 'name', message: `姓名长度不能超过20个字符（当前${person.name.length}个）` })
    }
    if (person.color && !COLOR_REGEX.test(person.color)) {
      errors.push({ category: '人员', index: index + 1, field: 'color', message: `颜色格式无效:"${person.color}"（应为 #RRGGBB）` })
    }
    if (
      person.baseRestDays !== undefined &&
      person.baseRestDays !== null &&
      (typeof person.baseRestDays !== 'number' || !Number.isInteger(person.baseRestDays) || person.baseRestDays < 0 || person.baseRestDays > 31)
    ) {
      errors.push({ category: '人员', index: index + 1, field: 'baseRestDays', message: `基础休息天数必须为 0-31 的整数（当前${person.baseRestDays}）` })
    }
  })

  normalizedData.shifts.forEach((shift, index) => {
    if (!shift.id || typeof shift.id !== 'string') {
      errors.push({ category: '班次', index: index + 1, field: 'id', message: 'id 不能为空' })
    } else if (seenShiftIds.has(shift.id)) {
      errors.push({ category: '班次', index: index + 1, field: 'id', message: `id "${shift.id}" 重复` })
    } else {
      seenShiftIds.add(shift.id)
    }
    if (!shift.name || typeof shift.name !== 'string' || shift.name.trim().length === 0) {
      errors.push({ category: '班次', index: index + 1, field: 'name', message: '名称不能为空' })
    } else if (shift.name.length > 20) {
      errors.push({ category: '班次', index: index + 1, field: 'name', message: `名称长度不能超过20个字符（当前${shift.name.length}个）` })
    }
    if (shift.color && !COLOR_REGEX.test(shift.color)) {
      errors.push({ category: '班次', index: index + 1, field: 'color', message: `颜色格式无效:"${shift.color}"（应为 #RRGGBB）` })
    }
    if (shift.isRest !== undefined && shift.isRest !== null && typeof shift.isRest !== 'boolean') {
      errors.push({ category: '班次', index: index + 1, field: 'isRest', message: `isRest 必须为布尔类型（当前${typeof shift.isRest}）` })
    }
  })

  ;(normalizedData.extraRestConfigs || []).forEach((config, index) => {
    const days = config.extraRestDays ?? 0;
    if (!Number.isInteger(days) || days < 0 || days > 31) {
      errors.push({ category: '额外休息配置', index: index + 1, field: 'extraRestDays', message: '额外休息天数必须为 0-31 的整数' });
    }
    if (typeof config.year !== 'number' || !Number.isInteger(config.year) || config.year < 2000) {
      errors.push({ category: '额外休息配置', index: index + 1, field: 'year', message: `年份无效（当前${config.year}，需 ≥ 2000）` })
    }
    if (typeof config.month !== 'number' || !Number.isInteger(config.month) || config.month < 1 || config.month > 12) {
      errors.push({ category: '额外休息配置', index: index + 1, field: 'month', message: `月份无效（当前${config.month}，需 1-12）` })
    }
  })

  ;(normalizedData.schedules || []).forEach((schedule, index) => {
    if (!schedule.id || typeof schedule.id !== 'string') {
      errors.push({ category: '排班', index: index + 1, field: 'id', message: 'id 不能为空' })
    } else if (seenScheduleIds.has(schedule.id)) {
      errors.push({ category: '排班', index: index + 1, field: 'id', message: `id "${schedule.id}" 重复` })
    } else {
      seenScheduleIds.add(schedule.id)
    }
    if (!schedule.personId || typeof schedule.personId !== 'string') {
      errors.push({ category: '排班', index: index + 1, field: 'personId', message: 'personId 不能为空' })
    }
    if (!schedule.shiftId || typeof schedule.shiftId !== 'string') {
      errors.push({ category: '排班', index: index + 1, field: 'shiftId', message: 'shiftId 不能为空' })
    }
    if (!isCalendarDate(schedule.date)) {
      errors.push({ category: '排班', index: index + 1, field: 'date', message: `日期格式无效:"${schedule.date}"（应为 YYYY-MM-DD）` })
    } else if (schedule.month && schedule.month !== schedule.date.slice(0, 7)) {
      errors.push({ category: '排班', index: index + 1, field: 'month', message: `月份格式无效:"${schedule.month}"（应为 YYYY-MM）` })
    }
    if (schedule.personId && !seenPersonIds.has(schedule.personId)) {
      errors.push({ category: '排班', index: index + 1, field: 'personId', message: `引用了不存在的人员 id "${schedule.personId}"` })
    }
    if (schedule.shiftId && !seenShiftIds.has(schedule.shiftId)) {
      errors.push({ category: '排班', index: index + 1, field: 'shiftId', message: `引用了不存在的班次 id "${schedule.shiftId}"` })
    }
  })

  if (errors.length > 0) {
    throw new ImportValidationError(errors)
  }

  return prepared
}

export function checkImportFileSize(file: File): void {
  if (file.size > MAX_FILE_SIZE) {
    const sizeMB = (file.size / (1024 * 1024)).toFixed(1)
    throw new Error(`文件过大（${sizeMB}MB），导入文件不能超过 10MB`)
  }
}
