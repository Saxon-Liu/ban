import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import type { Database, SqlJsStatic } from 'sql.js'
import {
  buildHolidayRemoteSourceUrl,
  HOLIDAY_REMOTE_SOURCE_TEMPLATES,
} from '../shared/holidayRemote'
import type {
  ExtraRestConfig,
  HolidayCalendarEntry,
  HolidayRegion,
  HolidaySource,
  HolidaySyncState,
  HolidayType,
  Person,
  PersonStatistics,
  PersonWithStatistics,
  Schedule,
  ScheduleHistoryDirection,
  ScheduleUndoEntry,
  Shift,
} from '../src/types'
import {
  BUILTIN_HOLIDAY_PAYLOAD,
  BUILTIN_HOLIDAY_REGION,
  BUILTIN_HOLIDAY_YEAR,
} from '../src/data/builtinHolidays'
import {
  DEFAULT_COLORS,
  DEFAULT_SHIFTS,
  SCHEDULE_HISTORY_LIMIT,
} from '../src/utils/constants'
import { hasScheduleOnDate } from '../shared/scheduleRules'
import { sortByOrder, sortCellSchedules } from '../src/utils/common';
import { isCalendarDate } from '../shared/calendarDate';
import {
  assertImportPayload, normalizeImportedShifts, validateImportData,
  type ImportedConfigData, type ImportedScheduleRecord,
} from '../src/services/configTransfer';

type SqlValue = string | number | Uint8Array | null
type SqlParams = SqlValue[] | Record<string, SqlValue>
type AnyRecord = Record<string, unknown>
const require = createRequire(import.meta.url)

type CreatePerson = Omit<Person, 'id' | 'createdAt' | 'updatedAt'>
type UpdatePerson = Partial<Omit<Person, 'id' | 'createdAt' | 'updatedAt'>>
type CreateShift = Omit<Shift, 'id' | 'createdAt' | 'updatedAt'>
type UpdateShift = Partial<Omit<Shift, 'id' | 'createdAt' | 'updatedAt'>>
type CreateSchedule = Omit<Schedule, 'id' | 'createdAt' | 'updatedAt'>
type UpdateSchedule = Partial<Omit<Schedule, 'id' | 'createdAt' | 'updatedAt'>>
type CreateExtraRestConfig = Omit<ExtraRestConfig, 'id' | 'createdAt' | 'updatedAt'>
type UpdateExtraRestConfig = Partial<Omit<ExtraRestConfig, 'id' | 'createdAt' | 'updatedAt'>>

type ImportOptions = {
  importArchivedPeople: boolean
  replaceAllBeforeImport: boolean
}

type SerializedScheduleRecord = Omit<Schedule, 'createdAt' | 'updatedAt'> & {
  createdAt: string
  updatedAt: string
}

type ExportConfigPayload = {
  version: string
  timestamp: string
  data: {
    people: Person[]
    shifts: Shift[]
    extraRestConfigs: ExtraRestConfig[]
    schedules?: SerializedScheduleRecord[]
  }
}

type HolidayCalendarRawDate = {
  date: string
  name?: string
  name_cn?: string
  name_en?: string
  type: HolidayType
}

type HolidayCalendarRawPayload = {
  year: number
  region: HolidayRegion
  dates: HolidayCalendarRawDate[]
}

type EffectiveHolidayEntry = HolidayCalendarEntry & {
  label: string
  marker: '休' | '班'
  typeLabel: string
}

type HolidaySourceSummary = {
  year: number
  source: HolidaySource
  count: number
}

type HolidayManagementSummary = {
  builtinYear: number
  activeSources: HolidaySourceSummary[]
  syncStates: HolidaySyncState[]
}

type HolidayYearStats = {
  total: number
  publicHoliday: number
  transferWorkday: number
}

const DB_FILE_NAME = 'ban.sqlite'
const INITIAL_SCHEMA_VERSION = 1
const SCHEMA_VERSION = 3;
const CLEAR_MONTH = '清空当月排班';
const CLEAR_PERSON_MONTH = '清空个人排班';
const REGION: HolidayRegion = BUILTIN_HOLIDAY_REGION
const REQUEST_TIMEOUT_MS = 8000
const AUTH_EXPIRY_HOURS = 1
const nowIso = () => new Date().toISOString()
const syncWaitBuffer = new Int32Array(new SharedArrayBuffer(4))

function waitForFileUnlock(delayMs: number) {
  Atomics.wait(syncWaitBuffer, 0, 0, delayMs)
}

function replaceFileWithRetry(sourceFile: string, targetFile: string) {
  const retryableCodes = new Set(['EACCES', 'EBUSY', 'EPERM'])
  let lastError: unknown

  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.renameSync(sourceFile, targetFile)
      return
    } catch (error) {
      lastError = error
      const code = error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : ''
      if (!retryableCodes.has(code) || attempt === 9) {
        throw error
      }
      waitForFileUnlock(25 * (attempt + 1))
    }
  }

  throw lastError
}

function generateId(): string {
  return crypto.randomUUID()
}

function toNullableIso(value: unknown): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString()
    }
  }
  return null
}

function parseTimestamp(value: unknown): string {
  return toNullableIso(value) || nowIso()
}

function boolToInt(value: unknown): number {
  return value ? 1 : 0
}

function intToBool(value: unknown): boolean {
  return Number(value) === 1
}

function getDateString(date: Date | string = new Date()): string {
  const d = typeof date === 'string' ? new Date(date) : date
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function getScheduleSlotKey(personId: string, date: string, shiftId: string) {
  return `${personId}::${date}::${shiftId}`
}

function getSchedulesForCell(schedules: Schedule[], date: string, shiftId: string): Schedule[] {
  return sortCellSchedules(
    schedules.filter((schedule) => schedule.date === date && schedule.shiftId === shiftId)
  )
}

function getRestShiftId(shifts: Shift[]): string | null {
  return shifts.find((shift) => shift.isRest)?.id || null
}

function buildPersonStatistics(params: {
  person: Person
  month: string
  schedules: Schedule[]
  extraRestDays: number
  restShiftId: string | null
}): PersonStatistics {
  const { person, month, schedules, extraRestDays, restShiftId } = params
  const scheduledRestDays = restShiftId
    ? schedules.filter(
      (schedule) =>
        schedule.personId === person.id &&
        schedule.month === month &&
        schedule.shiftId === restShiftId
    ).length
    : 0
  const baseRestDays = person.baseRestDays || 0
  const remainingRestDays = baseRestDays + extraRestDays - scheduledRestDays

  return {
    personId: person.id,
    month,
    baseRestDays,
    extraRestDays,
    scheduledRestDays,
    remainingRestDays,
    isOverRest: remainingRestDays < 0,
  }
}

function getDisplayName(entry: HolidayCalendarRawDate) {
  return entry.name_cn || entry.name || entry.name_en || ''
}

function assertHolidayPayload(payload: unknown): asserts payload is HolidayCalendarRawPayload {
  if (!payload || typeof payload !== 'object') {
    throw new Error('节假日数据必须是 JSON 对象')
  }

  const data = payload as Partial<HolidayCalendarRawPayload>
  if (typeof data.year !== 'number' || !Number.isInteger(data.year)) {
    throw new Error('节假日数据缺少有效年份')
  }
  if (data.region !== REGION) {
    throw new Error('仅支持 CN 地区节假日数据')
  }
  if (!Array.isArray(data.dates)) {
    throw new Error('节假日数据缺少 dates 数组')
  }

  data.dates.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`第 ${index + 1} 条节假日数据格式无效`)
    }
    if (!isCalendarDate(entry.date) || Number(entry.date.slice(0, 4)) !== data.year) {
      throw new Error(`第 ${index + 1} 条节假日日期格式无效`)
    }
    if (!['public_holiday', 'transfer_workday'].includes(entry.type)) {
      throw new Error(`第 ${index + 1} 条节假日类型无效`)
    }
    if (!getDisplayName(entry)) {
      throw new Error(`第 ${index + 1} 条节假日缺少名称`)
    }
  })
}

function normalizeHolidayEntries(
  payload: HolidayCalendarRawPayload,
  source: HolidaySource
): Omit<HolidayCalendarEntry, 'id' | 'createdAt' | 'updatedAt'>[] {
  return payload.dates.map((entry) => ({
    date: entry.date,
    year: payload.year,
    region: payload.region,
    name: entry.name || getDisplayName(entry),
    nameCn: entry.name_cn || entry.name || entry.name_en || '',
    nameEn: entry.name_en || entry.name || entry.name_cn || '',
    type: entry.type,
    source,
  }))
}

function withDisplay(entry: HolidayCalendarEntry): EffectiveHolidayEntry {
  const label = entry.nameCn || entry.name || entry.nameEn
  const isWorkday = entry.type === 'transfer_workday'
  return {
    ...entry,
    label,
    marker: isWorkday ? '班' : '休',
    typeLabel: isWorkday ? '调休工作日' : '法定节假日',
  }
}

async function fetchJsonWithTimeout(url: string) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    return await response.json()
  } finally {
    clearTimeout(timeout)
  }
}

const RESET_CODE_HASH =
  typeof __APP_RESET_CODE_HASH__ === 'string'
    ? __APP_RESET_CODE_HASH__
    : ''

function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex')
}

function verifySecretHash(secret: string, expectedHash: string): boolean {
  if (!expectedHash) return false
  const actualBuf = Buffer.from(hashSecret(secret), 'utf8')
  const expectedBuf = Buffer.from(expectedHash, 'utf8')
  if (actualBuf.length !== expectedBuf.length) {
    return false
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf)
}

function getEntryId(region: HolidayRegion, date: string, source: HolidaySource) {
  return `${region}:${date}:${source}`
}

function getSyncStateId(region: HolidayRegion, year: number) {
  return `${region}:${year}`
}

async function loadSqlJs() {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || ''
  const candidates = [
    path.resolve(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'),
    path.resolve(__dirname, '../node_modules/sql.js/dist/sql-wasm.wasm'),
    path.join(resourcesPath, 'node_modules/sql.js/dist/sql-wasm.wasm'),
    path.join(resourcesPath, 'app.asar/node_modules/sql.js/dist/sql-wasm.wasm'),
  ].filter(Boolean)
  const wasmPath = candidates.find((candidate) => fs.existsSync(candidate))
  const options = wasmPath
    ? { wasmBinary: await fsp.readFile(wasmPath) }
    : { locateFile: (file: string) => file }

  const initSqlJs = require('sql.js') as (options: unknown) => Promise<SqlJsStatic>
  return initSqlJs(options)
}

export class SQLiteAppService {
  private db: Database
  private savedBytes: Uint8Array;
  private builtinEnsured = false
  private session: { token: string; expiry: number; credentialVersion: number } | null = null

  private constructor(
    private readonly sql: SqlJsStatic,
    private readonly dbFile: string,
    bytes?: Uint8Array,
  ) {
    this.db = new sql.Database(bytes);
    this.migrate();
    this.savedBytes = this.save();
  }

  static async create(userDataPath: string): Promise<SQLiteAppService> {
    const dataDir = path.join(userDataPath, 'data')
    await fsp.mkdir(dataDir, { recursive: true })
    const dbFile = path.join(dataDir, DB_FILE_NAME)
    const SQL = await loadSqlJs()
    const bytes = fs.existsSync(dbFile) ? await fsp.readFile(dbFile) : undefined
    const service = new SQLiteAppService(SQL, dbFile, bytes);
    await service.initializeSystem()
    return service
  }

  async invoke(action: string, args: unknown[]): Promise<unknown> {
    switch (action) {
      case 'system.checkForUpdates':
        return this.checkForUpdates(String(args[0] || '0.0.0'))
      case 'auth.getState':
        return this.getAuthState()
      case 'auth.login':
        return this.login(String(args[0] || ''))
      case 'auth.logout':
        return this.logout()
      case 'auth.createPassword':
        return this.createPassword(String(args[0] || ''))
      case 'auth.resetPassword':
        return this.resetPassword(String(args[0] || ''), args[1] === null ? null : String(args[1] || ''))
      case 'auth.changePassword':
        return this.changePassword(String(args[0] || ''), String(args[1] || ''))
      case 'auth.isSessionValid':
        return this.isSessionValid()
      case 'auth.refreshSession':
        return this.refreshSession()
      case 'people.getAll':
        return this.getPeople(false)
      case 'people.getAllIncludingArchived':
        return this.getPeople(true)
      case 'people.getAllWithStatistics':
        return this.getAllPeopleWithStatistics(String(args[0] || ''))
      case 'people.getNextColor':
        return this.getNextPersonColor()
      case 'people.hasScheduleRecords':
        return this.hasPersonScheduleRecords(String(args[0] || ''))
      case 'people.isNameExists':
        return this.isPersonNameExists(String(args[0] || ''), args[1] as string | undefined)
      case 'people.create':
        return this.createPerson(args[0] as CreatePerson)
      case 'people.update':
        return this.updatePerson(String(args[0] || ''), args[1] as UpdatePerson)
      case 'people.delete':
        return this.deletePerson(String(args[0] || ''))
      case 'people.batchUpdate':
        return this.batchUpdatePeople(args[0] as Array<{ id: string; data: UpdatePerson }>)
      case 'shifts.getAll':
        return this.getShifts(false)
      case 'shifts.getAllIncludingArchived':
        return this.getShifts(true)
      case 'shifts.hasScheduleRecords':
        return this.hasShiftScheduleRecords(String(args[0] || ''))
      case 'shifts.isNameExists':
        return this.isShiftNameExists(String(args[0] || ''), args[1] as string | undefined)
      case 'shifts.create':
        return this.createShift(args[0] as CreateShift)
      case 'shifts.update':
        return this.updateShift(String(args[0] || ''), args[1] as UpdateShift)
      case 'shifts.delete':
        return this.deleteShift(String(args[0] || ''))
      case 'shifts.batchUpdate':
        return this.batchUpdateShifts(args[0] as Array<{ id: string; data: UpdateShift }>)
      case 'extraRestConfigs.getAll':
        return this.getExtraRestConfigs()
      case 'extraRestConfigs.getByYear':
        return this.getExtraRestConfigsByYear(Number(args[0]))
      case 'extraRestConfigs.getByYearAndMonth':
        return this.getExtraRestConfigByYearAndMonth(Number(args[0]), Number(args[1]))
      case 'extraRestConfigs.create':
        return this.createExtraRestConfig(args[0] as CreateExtraRestConfig)
      case 'extraRestConfigs.update':
        return this.updateExtraRestConfig(String(args[0] || ''), args[1] as UpdateExtraRestConfig)
      case 'extraRestConfigs.batchUpsert':
        return this.batchUpsertExtraRestConfigs(args[0] as CreateExtraRestConfig[])
      case 'schedules.getAll':
        return this.getAllSchedules()
      case 'schedules.getByMonth':
        return this.getSchedulesByMonth(String(args[0] || ''))
      case 'schedules.getByDate':
        return this.getSchedulesByDate(String(args[0] || ''))
      case 'schedules.getByPersonAndMonth':
        return this.getSchedulesByPersonAndMonth(String(args[0] || ''), String(args[1] || ''))
      case 'schedules.getByPersonAndDate':
        return this.getScheduleByPersonAndDate(String(args[0] || ''), String(args[1] || ''))
      case 'schedules.getAllByPersonAndDate':
        return this.getSchedulesByPersonAndDate(String(args[0] || ''), String(args[1] || ''))
      case 'schedules.update':
        return this.updateSchedule(String(args[0] || ''), args[1] as UpdateSchedule)
      case 'schedules.create':
        return this.createSchedule(args[0] as CreateSchedule)
      case 'schedules.batchCreate':
        return this.batchCreateSchedules(args[0] as CreateSchedule[])
      case 'schedules.delete':
        return this.deleteSchedule(String(args[0] || ''))
      case 'schedules.batchUpdate':
        return this.batchUpdateSchedules(args[0] as Array<{ id: string; data: UpdateSchedule }>)
      case 'schedule.getUndo':
        return this.getSchedulePreview(String(args[0] || ''), 'undo');
      case 'schedule.getRedo':
        return this.getSchedulePreview(String(args[0] || ''), 'redo');
      case 'schedule.undo':
        return this.applyScheduleHistory(String(args[0] || ''), String(args[1] || ''), 'undo');
      case 'schedule.redo':
        return this.applyScheduleHistory(String(args[0] || ''), String(args[1] || ''), 'redo');
      case 'schedule.assignShift':
        return this.assignShiftToPerson(args[0] as { personId: string; shiftId: string; date: string })
      case 'schedule.appendToCell':
        return this.appendScheduleToCell(args[0] as { personId: string; shiftId: string; date: string; month: string })
      case 'schedule.insertIntoCell':
        return this.insertScheduleIntoCell(args[0] as { personId: string; shiftId: string; date: string; month: string; targetIndex: number })
      case 'schedule.reorderCell':
        return this.reorderSchedulesInCell(args[0] as { personId: string; date: string; shiftId: string; targetIndex: number; schedules: Schedule[] })
      case 'schedule.moveToCell':
        return this.moveScheduleToCell(args[0] as { personId: string; sourceDate: string; sourceShiftId: string; targetDate: string; targetShiftId: string; month: string; targetIndex: number })
      case 'schedule.transferCell':
        return this.transferCellSchedules(args[0] as { sourceDate: string; sourceShiftId: string; targetDate: string; targetShiftId: string; month: string; schedules: Schedule[]; mode: 'copy' | 'move' })
      case 'schedule.removeByIdentity':
        return this.removeScheduleByIdentity(String(args[0] || ''), String(args[1] || ''), String(args[2] || ''))
      case 'schedule.clearMonth':
        return this.clearMonthSchedules(String(args[0] || ''))
      case 'schedule.clearPersonMonth':
        return this.clearPersonMonthSchedules(String(args[0] || ''), String(args[1] || ''))
      case 'holidays.ensureBuiltin':
        return this.ensureBuiltinHolidays()
      case 'holidays.restoreBuiltin':
        return this.restoreBuiltinHolidays()
      case 'holidays.getEffectiveMonthDateMap':
        return this.getEffectiveMonthDateEntries(args[0] as HolidayRegion, String(args[1] || ''))
      case 'holidays.importJson':
        return this.importHolidayJson(args[0])
      case 'holidays.syncYearFromRemote':
        return this.syncYearFromRemote(Number(args[0]))
      case 'holidays.getManagementSummary':
        return this.getHolidayManagementSummary()
      case 'holidays.getYearStats':
        return this.getHolidayYearStats(args[0] as HolidayRegion, Number(args[1]))
      case 'holidays.clearRemote':
        return this.deleteHolidayEntriesBySource('remote')
      case 'holidays.clearManualImport':
        return this.deleteHolidayEntriesBySource('manual-import')
      case 'config.export':
        return this.exportConfiguration(Boolean(args[0]), Boolean(args[1]))
      case 'config.import':
        return this.importConfiguration(args[0] as ImportedConfigData, args[1] as ImportOptions)
      case 'config.reinitialize':
        return this.reinitialize(args[0] as { resetPassword?: boolean })
      case 'settings.get':
        return this.getSettings()
      case 'settings.update':
        return this.updateSettings(args[0] as Record<string, unknown>)
      default:
        throw new Error(`未知应用动作: ${action}`)
    }
  }

  private migrate() {
    this.db.run(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS people (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        base_rest_days INTEGER NOT NULL DEFAULT 0,
        order_index INTEGER,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_people_name ON people(name);
      CREATE TABLE IF NOT EXISTS shifts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        is_rest INTEGER NOT NULL DEFAULT 0,
        order_index INTEGER,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shifts_name ON shifts(name);
      CREATE INDEX IF NOT EXISTS idx_shifts_is_rest ON shifts(is_rest);
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        person_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        date TEXT NOT NULL,
        month TEXT NOT NULL,
        order_index INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_schedules_person ON schedules(person_id);
      CREATE INDEX IF NOT EXISTS idx_schedules_shift ON schedules(shift_id);
      CREATE INDEX IF NOT EXISTS idx_schedules_date ON schedules(date);
      CREATE INDEX IF NOT EXISTS idx_schedules_month ON schedules(month);
      CREATE INDEX IF NOT EXISTS idx_schedules_person_month ON schedules(person_id, month);
      CREATE INDEX IF NOT EXISTS idx_schedules_person_date ON schedules(person_id, date);
      CREATE TABLE IF NOT EXISTS extra_rest_configs (
        id TEXT PRIMARY KEY,
        year INTEGER NOT NULL,
        month INTEGER NOT NULL,
        extra_rest_days INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(year, month)
      );
      CREATE INDEX IF NOT EXISTS idx_extra_rest_year ON extra_rest_configs(year);
      CREATE TABLE IF NOT EXISTS holiday_calendar_entries (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        year INTEGER NOT NULL,
        region TEXT NOT NULL,
        name TEXT NOT NULL,
        name_cn TEXT NOT NULL,
        name_en TEXT NOT NULL,
        type TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_holiday_region_year ON holiday_calendar_entries(region, year);
      CREATE INDEX IF NOT EXISTS idx_holiday_source ON holiday_calendar_entries(source);
      CREATE INDEX IF NOT EXISTS idx_holiday_region_year_source ON holiday_calendar_entries(region, year, source);
      CREATE TABLE IF NOT EXISTS holiday_sync_states (
        id TEXT PRIMARY KEY,
        region TEXT NOT NULL,
        year INTEGER NOT NULL,
        last_source_url TEXT,
        last_sync_at TEXT,
        last_sync_status TEXT,
        last_sync_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(region, year)
      );
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_credentials (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS undo_history (
        id TEXT PRIMARY KEY,
        month TEXT NOT NULL,
        operation_type TEXT NOT NULL,
        before_json TEXT NOT NULL,
        after_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `)
    this.run('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)', [
      INITIAL_SCHEMA_VERSION,
      nowIso(),
    ])

    const currentVersion = Number(this.get<{ version: number }>('SELECT MAX(version) AS version FROM schema_migrations')?.version || 0)
    if (currentVersion < 2) {
      this.db.run('BEGIN')
      try {
        this.db.run(`
          CREATE TABLE schedules_v2 (
            id TEXT PRIMARY KEY,
            person_id TEXT NOT NULL,
            shift_id TEXT NOT NULL,
            date TEXT NOT NULL,
            month TEXT NOT NULL,
            order_index INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          INSERT INTO schedules_v2(id, person_id, shift_id, date, month, order_index, created_at, updated_at)
            SELECT id, person_id, shift_id, date, month, order_index, created_at, updated_at FROM schedules;
          DROP TABLE schedules;
          ALTER TABLE schedules_v2 RENAME TO schedules;
          CREATE INDEX idx_schedules_person ON schedules(person_id);
          CREATE INDEX idx_schedules_shift ON schedules(shift_id);
          CREATE INDEX idx_schedules_date ON schedules(date);
          CREATE INDEX idx_schedules_month ON schedules(month);
          CREATE INDEX idx_schedules_person_month ON schedules(person_id, month);
          CREATE INDEX idx_schedules_person_date ON schedules(person_id, date);
        `)
        this.run('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)', [
          2,
          nowIso(),
        ])
        this.db.run('COMMIT')
      } catch (error) {
        this.db.run('ROLLBACK')
        throw error
      }
    }
    if (currentVersion < 3) {
      this.db.run('BEGIN');
      try {
        // 原来每月的一条记录都是尚未撤销的操作。
        this.db.run(`
          ALTER TABLE undo_history ADD COLUMN undone INTEGER NOT NULL DEFAULT 0;
          CREATE INDEX idx_history_month_direction ON undo_history(month, undone);
        `);
        this.run('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)', [SCHEMA_VERSION, nowIso()]);
        this.db.run('COMMIT');
      } catch (error) {
        this.db.run('ROLLBACK');
        throw error;
      }
    }
  }

  private save() {
    const tmpFile = `${this.dbFile}.tmp`
    try {
      const bytes = this.db.export();
      fs.writeFileSync(tmpFile, bytes);
      replaceFileWithRetry(tmpFile, this.dbFile);
      return bytes;
    } catch (error) {
      try {
        if (fs.existsSync(tmpFile)) {
          fs.unlinkSync(tmpFile)
        }
      } catch {
        // Ignore cleanup failure so the original persistence error surfaces.
      }
      throw error
    }
  }

  private all<T>(sql: string, params: SqlParams = []): T[] {
    const stmt = this.db.prepare(sql)
    try {
      stmt.bind(params as never)
      const rows: T[] = []
      while (stmt.step()) {
        rows.push(stmt.getAsObject() as T)
      }
      return rows
    } finally {
      stmt.free()
    }
  }

  private get<T>(sql: string, params: SqlParams = []): T | null {
    const stmt = this.db.prepare(sql)
    try {
      stmt.bind(params as never)
      return stmt.step() ? (stmt.getAsObject() as T) : null
    } finally {
      stmt.free()
    }
  }

  private run(sql: string, params: SqlParams = []) {
    this.db.run(sql, params as never)
  }

  private mutate<T>(fn: () => T): T {
    const previousSession = this.session;
    const previousBuiltinEnsured = this.builtinEnsured;
    this.db.run('BEGIN')
    let committed = false
    try {
      const result = fn()
      this.db.run('COMMIT')
      committed = true
      this.savedBytes = this.save();
      return result
    } catch (error) {
      this.session = previousSession;
      this.builtinEnsured = previousBuiltinEnsured;
      if (committed) {
        // sql.js 已提交到内存，文件替换失败时从上次成功写入的快照恢复。
        this.db.close();
        this.db = new this.sql.Database(this.savedBytes);
      } else {
        this.db.run('ROLLBACK');
      }
      throw error
    }
  }

  private toPerson(row: AnyRecord): Person {
    return {
      id: String(row.id),
      name: String(row.name),
      color: String(row.color),
      baseRestDays: Number(row.base_rest_days || 0),
      order: row.order_index == null ? undefined : Number(row.order_index),
      archivedAt: (row.archived_at as string | null) as unknown as Date | null,
      createdAt: String(row.created_at) as unknown as Date,
      updatedAt: String(row.updated_at) as unknown as Date,
    }
  }

  private toShift(row: AnyRecord): Shift {
    return {
      id: String(row.id),
      name: String(row.name),
      color: String(row.color),
      isRest: intToBool(row.is_rest),
      order: row.order_index == null ? undefined : Number(row.order_index),
      archivedAt: (row.archived_at as string | null) as unknown as Date | null,
      createdAt: String(row.created_at) as unknown as Date,
      updatedAt: String(row.updated_at) as unknown as Date,
    }
  }

  private toSchedule(row: AnyRecord): Schedule {
    return {
      id: String(row.id),
      personId: String(row.person_id),
      shiftId: String(row.shift_id),
      date: String(row.date),
      month: String(row.month),
      order: Number(row.order_index || 0),
      createdAt: String(row.created_at) as unknown as Date,
      updatedAt: String(row.updated_at) as unknown as Date,
    }
  }

  private toExtraRestConfig(row: AnyRecord): ExtraRestConfig {
    return {
      id: String(row.id),
      year: Number(row.year),
      month: Number(row.month),
      extraRestDays: Number(row.extra_rest_days || 0),
      createdAt: String(row.created_at) as unknown as Date,
      updatedAt: String(row.updated_at) as unknown as Date,
    }
  }

  private toHolidayEntry(row: AnyRecord): HolidayCalendarEntry {
    return {
      id: String(row.id),
      date: String(row.date),
      year: Number(row.year),
      region: row.region as HolidayRegion,
      name: String(row.name),
      nameCn: String(row.name_cn),
      nameEn: String(row.name_en),
      type: row.type as HolidayType,
      source: row.source as HolidaySource,
      createdAt: String(row.created_at) as unknown as Date,
      updatedAt: String(row.updated_at) as unknown as Date,
    }
  }

  private toHolidaySyncState(row: AnyRecord): HolidaySyncState {
    return {
      id: String(row.id),
      region: row.region as HolidayRegion,
      year: Number(row.year),
      lastSourceUrl: row.last_source_url ? String(row.last_source_url) : undefined,
      lastSyncAt: row.last_sync_at ? (String(row.last_sync_at) as unknown as Date) : undefined,
      lastSyncStatus: row.last_sync_status as 'success' | 'failed' | undefined,
      lastSyncMessage: row.last_sync_message ? String(row.last_sync_message) : undefined,
      createdAt: String(row.created_at) as unknown as Date,
      updatedAt: String(row.updated_at) as unknown as Date,
    }
  }

  async initializeSystem(): Promise<void> {
    this.initializeDefaultShifts()
  }

  initializeDefaultShifts(): void {
    const count = Number(this.get<{ count: number }>('SELECT COUNT(*) AS count FROM shifts')?.count || 0)
    if (count > 0) return
    this.mutate(() => {
      this.insertDefaultShiftsIfEmpty()
    })
  }

  private insertDefaultShiftsIfEmpty(): void {
    const count = Number(this.get<{ count: number }>('SELECT COUNT(*) AS count FROM shifts')?.count || 0)
    if (count > 0) return
    const timestamp = nowIso()
    DEFAULT_SHIFTS.forEach((shift, index) => {
      this.run(
        `INSERT INTO shifts(id, name, color, is_rest, order_index, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        [shift.id, shift.name, shift.color, boolToInt(shift.isRest), index + 1, timestamp, timestamp]
      )
    })
  }

  private getCredential(key: string): string | null {
    return this.get<{ value: string }>('SELECT value FROM auth_credentials WHERE key = ?', [key])?.value || null
  }

  private setCredential(key: string, value: string) {
    this.run(
      `INSERT INTO auth_credentials(key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, nowIso()]
    )
  }

  private readCredentialVersion(): number {
    const raw = Number(this.getCredential('credential_version'))
    return Number.isInteger(raw) && raw > 0 ? raw : 1
  }

  private getPasswordHash(): string | null {
    return this.getCredential('password_hash')
  }

  getAuthState() {
    const hasCustomPassword = Boolean(this.getPasswordHash())
    return {
      initialized: hasCustomPassword,
      hasCustomPassword,
      canResetPassword: Boolean(RESET_CODE_HASH),
      authenticated: this.isSessionValid(),
      credentialVersion: this.readCredentialVersion(),
    }
  }

  verifyPassword(password: string): boolean {
    return verifySecretHash(password, this.getPasswordHash() || '')
  }

  login(password: string) {
    if (!this.verifyPassword(password)) {
      return { success: false }
    }
    const token = generateId()
    this.session = {
      token,
      expiry: Date.now() + AUTH_EXPIRY_HOURS * 60 * 60 * 1000,
      credentialVersion: this.readCredentialVersion(),
    }
    return { success: true, token, expiresAt: this.session.expiry }
  }

  logout() {
    this.session = null
    return { success: true }
  }

  isSessionValid(): boolean {
    if (!this.session) return false
    if (this.session.credentialVersion !== this.readCredentialVersion()) {
      this.session = null
      return false
    }
    if (Date.now() > this.session.expiry) {
      this.session = null
      return false
    }
    return true
  }

  refreshSession(): boolean {
    if (!this.isSessionValid() || !this.session) return false
    this.session.expiry = Date.now() + AUTH_EXPIRY_HOURS * 60 * 60 * 1000
    return true
  }

  createPassword(password: string) {
    if (this.getPasswordHash()) {
      throw new Error('密码已初始化')
    }
    this.updatePasswordAndInvalidate(password)
    return this.login(password)
  }

  private updatePasswordAndInvalidate(password: string | null) {
    if (password !== null && (!password.trim() || password.length < 4)) {
      throw new Error('密码至少 4 位，不能全为空格')
    }
    this.mutate(() => {
      if (password === null) {
        this.run('DELETE FROM auth_credentials WHERE key = ?', ['password_hash'])
      } else {
        this.setCredential('password_hash', hashSecret(password))
      }
      this.invalidateSessions()
    })
  }

  // 与密码变更或系统初始化共用事务，落盘失败时一起回滚。
  private invalidateSessions() {
    this.setCredential('credential_version', String(this.readCredentialVersion() + 1))
    this.session = null
  }

  resetPassword(resetCode: string, password: string | null) {
    if (!verifySecretHash(resetCode, RESET_CODE_HASH)) {
      return { success: false }
    }
    this.updatePasswordAndInvalidate(password)
    return { success: true }
  }

  changePassword(oldPassword: string, newPassword: string) {
    if (!this.verifyPassword(oldPassword)) {
      return { success: false }
    }
    this.updatePasswordAndInvalidate(newPassword)
    return { success: true }
  }

  getPeople(includeArchived: boolean): Person[] {
    const rows = this.all<AnyRecord>(
      includeArchived
        ? 'SELECT * FROM people'
        : 'SELECT * FROM people WHERE archived_at IS NULL'
    )
    return sortByOrder(rows.map((row) => this.toPerson(row)), { fallbackOrder: Number.MAX_SAFE_INTEGER });
  }

  private getPersonById(id: string): Person | null {
    const row = this.get<AnyRecord>('SELECT * FROM people WHERE id = ?', [id])
    return row ? this.toPerson(row) : null
  }

  createPerson(data: CreatePerson): Person {
    return this.mutate(() => {
      const timestamp = nowIso()
      const maxOrder = Number(this.get<{ maxOrder: number }>('SELECT MAX(order_index) AS maxOrder FROM people')?.maxOrder || 0)
      const person: Person = {
        id: generateId(),
        ...data,
        archivedAt: null,
        order: maxOrder + 1,
        createdAt: timestamp as unknown as Date,
        updatedAt: timestamp as unknown as Date,
      }
      this.insertPerson(person)
      return person
    })
  }

  private insertPerson(person: Person) {
    this.run(
      `INSERT OR REPLACE INTO people(id, name, color, base_rest_days, order_index, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        person.id,
        person.name,
        person.color,
        person.baseRestDays || 0,
        typeof person.order === 'number' ? person.order : null,
        toNullableIso(person.archivedAt),
        parseTimestamp(person.createdAt),
        parseTimestamp(person.updatedAt),
      ]
    )
  }

  updatePerson(id: string, data: UpdatePerson): Person {
    return this.mutate(() => {
      const person = this.getPersonById(id)
      if (!person) throw new Error(`人员不存在: ${id}`)
      const next: Person = {
        ...person,
        ...data,
        updatedAt: nowIso() as unknown as Date,
      }
      if (next.archivedAt && !person.archivedAt) this.run('DELETE FROM undo_history')
      this.insertPerson(next)
      return next
    })
  }

  deletePerson(id: string): boolean {
    return this.mutate(() => {
      const person = this.getPersonById(id)
      if (!person) throw new Error(`人员不存在: ${id}`)
      if (person.archivedAt) return true
      this.run('DELETE FROM undo_history')
      const today = getDateString()
      this.run('DELETE FROM schedules WHERE person_id = ? AND date >= ?', [id, today])
      this.insertPerson({
        ...person,
        archivedAt: nowIso() as unknown as Date,
        updatedAt: nowIso() as unknown as Date,
      })
      return true
    })
  }

  batchUpdatePeople(updates: Array<{ id: string; data: UpdatePerson }>): Person[] {
    return this.mutate(() => updates.map(({ id, data }) => {
      const person = this.getPersonById(id)
      if (!person) throw new Error(`人员不存在: ${id}`)
      const next = { ...person, ...data, updatedAt: nowIso() as unknown as Date }
      this.insertPerson(next)
      return next
    }))
  }

  getAllPeopleWithStatistics(month: string): PersonWithStatistics[] {
    const people = this.getPeople(false)
    const schedules = this.getSchedulesByMonth(month)
    const shifts = this.getShifts(true)
    const [year, monthNum] = month.split('-').map(Number)
    const extraRestConfig = this.getExtraRestConfigByYearAndMonth(year, monthNum)
    const extraRestDays = extraRestConfig?.extraRestDays || 0
    const restShiftId = getRestShiftId(shifts)
    return people.map((person) => ({
      ...person,
      statistics: buildPersonStatistics({
        person,
        month,
        schedules,
        extraRestDays,
        restShiftId,
      }),
    }))
  }

  getNextPersonColor(): string {
    const usedColors = new Set(this.getPeople(false).map((person) => person.color))
    for (const color of DEFAULT_COLORS) {
      if (!usedColors.has(color)) return color
    }
    return DEFAULT_COLORS[Math.floor(Math.random() * DEFAULT_COLORS.length)]
  }

  hasPersonScheduleRecords(personId: string): boolean {
    return Number(this.get<{ count: number }>('SELECT COUNT(*) AS count FROM schedules WHERE person_id = ?', [personId])?.count || 0) > 0
  }

  isPersonNameExists(name: string, excludeId?: string): boolean {
    const rows = this.all<AnyRecord>('SELECT id FROM people WHERE TRIM(name) = ? AND archived_at IS NULL', [name.trim()]);
    return excludeId ? rows.some((row) => String(row.id) !== excludeId) : rows.length > 0
  }

  getShifts(includeArchived: boolean): Shift[] {
    const rows = this.all<AnyRecord>(
      includeArchived
        ? 'SELECT * FROM shifts'
        : 'SELECT * FROM shifts WHERE archived_at IS NULL'
    )
    return sortByOrder(rows.map((row) => this.toShift(row)), { fallbackOrder: Number.MAX_SAFE_INTEGER });
  }

  private getShiftById(id: string): Shift | null {
    const row = this.get<AnyRecord>('SELECT * FROM shifts WHERE id = ?', [id])
    return row ? this.toShift(row) : null
  }

  createShift(data: CreateShift): Shift {
    return this.mutate(() => {
      const timestamp = nowIso()
      const maxOrder = Number(this.get<{ maxOrder: number }>('SELECT MAX(order_index) AS maxOrder FROM shifts')?.maxOrder || 0)
      const shift: Shift = {
        id: generateId(),
        ...data,
        archivedAt: null,
        order: maxOrder + 1,
        createdAt: timestamp as unknown as Date,
        updatedAt: timestamp as unknown as Date,
      }
      this.insertShift(shift)
      return shift
    })
  }

  private insertShift(shift: Shift) {
    this.run(
      `INSERT OR REPLACE INTO shifts(id, name, color, is_rest, order_index, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        shift.id,
        shift.name,
        shift.color,
        boolToInt(shift.isRest),
        typeof shift.order === 'number' ? shift.order : null,
        toNullableIso(shift.archivedAt),
        parseTimestamp(shift.createdAt),
        parseTimestamp(shift.updatedAt),
      ]
    )
  }

  updateShift(id: string, data: UpdateShift): Shift {
    return this.mutate(() => {
      const shift = this.getShiftById(id)
      if (!shift) throw new Error(`班次不存在: ${id}`)
      const next = { ...shift, ...data, updatedAt: nowIso() as unknown as Date }
      if (next.archivedAt && !shift.archivedAt) this.run('DELETE FROM undo_history')
      this.insertShift(next)
      return next
    })
  }

  deleteShift(id: string): boolean {
    return this.mutate(() => {
      const shift = this.getShiftById(id)
      if (!shift) throw new Error(`班次不存在: ${id}`)
      if (shift.isRest) throw new Error('“休”不可删除')
      if (shift.archivedAt) return true
      this.run('DELETE FROM undo_history')
      this.insertShift({
        ...shift,
        archivedAt: nowIso() as unknown as Date,
        updatedAt: nowIso() as unknown as Date,
      })
      return true
    })
  }

  batchUpdateShifts(updates: Array<{ id: string; data: UpdateShift }>): Shift[] {
    return this.mutate(() => updates.map(({ id, data }) => {
      const shift = this.getShiftById(id)
      if (!shift) throw new Error(`班次不存在: ${id}`)
      const next = { ...shift, ...data, updatedAt: nowIso() as unknown as Date }
      this.insertShift(next)
      return next
    }))
  }

  hasShiftScheduleRecords(shiftId: string): boolean {
    return Number(this.get<{ count: number }>('SELECT COUNT(*) AS count FROM schedules WHERE shift_id = ?', [shiftId])?.count || 0) > 0
  }

  isShiftNameExists(name: string, excludeId?: string): boolean {
    const rows = this.all<AnyRecord>('SELECT id FROM shifts WHERE TRIM(name) = ? AND archived_at IS NULL', [name.trim()]);
    return excludeId ? rows.some((row) => String(row.id) !== excludeId) : rows.length > 0
  }

  getExtraRestConfigs(): ExtraRestConfig[] {
    return this.all<AnyRecord>('SELECT * FROM extra_rest_configs').map((row) => this.toExtraRestConfig(row))
  }

  getExtraRestConfigsByYear(year: number): ExtraRestConfig[] {
    return this.all<AnyRecord>('SELECT * FROM extra_rest_configs WHERE year = ?', [year]).map((row) => this.toExtraRestConfig(row))
  }

  getExtraRestConfigByYearAndMonth(year: number, month: number): ExtraRestConfig | null {
    const row = this.get<AnyRecord>('SELECT * FROM extra_rest_configs WHERE year = ? AND month = ?', [year, month])
    return row ? this.toExtraRestConfig(row) : null
  }

  createExtraRestConfig(data: CreateExtraRestConfig): ExtraRestConfig {
    return this.mutate(() => {
      const timestamp = nowIso()
      const config: ExtraRestConfig = {
        id: generateId(),
        ...data,
        createdAt: timestamp as unknown as Date,
        updatedAt: timestamp as unknown as Date,
      }
      this.insertExtraRestConfig(config)
      return config
    })
  }

  private insertExtraRestConfig(config: ExtraRestConfig) {
    this.run(
      `INSERT OR REPLACE INTO extra_rest_configs(id, year, month, extra_rest_days, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        config.id,
        config.year,
        config.month,
        config.extraRestDays || 0,
        parseTimestamp(config.createdAt),
        parseTimestamp(config.updatedAt),
      ]
    )
  }

  updateExtraRestConfig(id: string, data: UpdateExtraRestConfig): ExtraRestConfig {
    return this.mutate(() => {
      const existing = this.get<AnyRecord>('SELECT * FROM extra_rest_configs WHERE id = ?', [id])
      if (!existing) throw new Error(`额外休息配置不存在: ${id}`)
      const next = { ...this.toExtraRestConfig(existing), ...data, updatedAt: nowIso() as unknown as Date }
      this.insertExtraRestConfig(next)
      return next
    })
  }

  batchUpsertExtraRestConfigs(configs: CreateExtraRestConfig[]): ExtraRestConfig[] {
    return this.mutate(() => configs.map((config) => {
      const existing = this.getExtraRestConfigByYearAndMonth(config.year, config.month)
      if (existing) {
        const next = { ...existing, extraRestDays: config.extraRestDays, updatedAt: nowIso() as unknown as Date }
        this.insertExtraRestConfig(next)
        return next
      }
      const next: ExtraRestConfig = {
        id: generateId(),
        ...config,
        createdAt: nowIso() as unknown as Date,
        updatedAt: nowIso() as unknown as Date,
      }
      this.insertExtraRestConfig(next)
      return next
    }))
  }

  getAllSchedules(): Schedule[] {
    return this.all<AnyRecord>('SELECT * FROM schedules').map((row) => this.toSchedule(row))
  }

  getSchedulesByMonth(month: string): Schedule[] {
    return this.all<AnyRecord>('SELECT * FROM schedules WHERE month = ?', [month]).map((row) => this.toSchedule(row))
  }

  getSchedulesByDate(date: string): Schedule[] {
    return this.all<AnyRecord>('SELECT * FROM schedules WHERE date = ?', [date]).map((row) => this.toSchedule(row))
  }

  getSchedulesByPersonAndMonth(personId: string, month: string): Schedule[] {
    return this.all<AnyRecord>('SELECT * FROM schedules WHERE person_id = ? AND month = ?', [personId, month]).map((row) => this.toSchedule(row))
  }

  getScheduleByPersonAndDate(personId: string, date: string): Schedule | null {
    const row = this.get<AnyRecord>('SELECT * FROM schedules WHERE person_id = ? AND date = ?', [personId, date])
    return row ? this.toSchedule(row) : null
  }

  getSchedulesByPersonAndDate(personId: string, date: string): Schedule[] {
    return this.all<AnyRecord>(
      'SELECT * FROM schedules WHERE person_id = ? AND date = ? ORDER BY order_index, created_at',
      [personId, date]
    ).map((row) => this.toSchedule(row))
  }

  private getScheduleById(id: string): Schedule | null {
    const row = this.get<AnyRecord>('SELECT * FROM schedules WHERE id = ?', [id])
    return row ? this.toSchedule(row) : null
  }

  private getScheduleHistoryHead(month: string, direction: ScheduleHistoryDirection) {
    // rowid 按写入顺序递增，即使两次操作时间相同也能找到正确的下一步。
    const redo = direction === 'redo';
    const entry = this.get<{ id: string; label: string; before_json: string; after_json: string }>(
      `SELECT id, operation_type AS label, before_json, after_json FROM undo_history
       WHERE month = ? AND undone = ? ORDER BY rowid ${redo ? 'ASC' : 'DESC'} LIMIT 1`,
      [month, boolToInt(redo)]
    );
    if (!entry) return null;
    const before: Schedule[] = JSON.parse(entry.before_json);
    const after: Schedule[] = JSON.parse(entry.after_json);
    return { id: entry.id, label: entry.label, before, after };
  }

  private getSchedulePreview(month: string, direction: ScheduleHistoryDirection): ScheduleUndoEntry | null {
    const entry = this.getScheduleHistoryHead(month, direction);
    if (!entry) return null;
    const { id, label, before, after } = entry;
    if (label === CLEAR_MONTH || label === CLEAR_PERSON_MONTH) {
      return {
        id, label,
        personIds: [...new Set(before.map(row => row.personId))],
        clearedCount: before.length,
        before: before.length === 1 ? { date: before[0].date, shiftId: before[0].shiftId } : null,
        after: null,
      };
    }

    // 跨日整格移动会重新生成排班 ID。按人员匹配，排除插入或移动时仅顺延的同格人员。
    const previous = new Map(before.map(row => [row.personId, row]));
    let affected = after.filter(row => {
      const old = previous.get(row.personId);
      return old?.date !== row.date || old.shiftId !== row.shiftId;
    });
    const isReorder = after.length > 0 && !affected.length;
    if (!after.length) {
      affected = before;
    } else if (isReorder) {
      // 删除后序号可能有空缺。用当前格补齐差异快照中未写入的人员，比较实际位置。
      const { date, shiftId } = after[0];
      const current = getSchedulesForCell(this.getSchedulesByDate(date), date, shiftId);
      const target = new Map((direction === 'undo' ? before : after).map(row => [row.id, row]));
      const reordered = sortCellSchedules(current.map(row => target.get(row.id) ?? row));
      affected = current.filter((row, index) => row.id !== reordered[index].id);
    }

    // 一次操作只涉及一对来源格和目标格，整格复制只记录实际新增的目标排班。
    const first = affected[0];
    if (!first) return null;
    const original = isReorder ? first : previous.get(first.personId);
    return {
      id, label,
      personIds: affected.map(row => row.personId),
      before: original ? { date: original.date, shiftId: original.shiftId } : null,
      after: after.length ? { date: first.date, shiftId: first.shiftId } : null,
    };
  }

  private recordScheduleChange(month: string, label: string, before: Schedule[], after: Schedule[]) {
    if (!before.length && !after.length) return;
    this.run('DELETE FROM undo_history WHERE month = ? AND undone = 1', [month]);
    this.run(
      'INSERT INTO undo_history(id, month, operation_type, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [generateId(), month, label, JSON.stringify(before), JSON.stringify(after), nowIso()]
    );
    this.run(
      `DELETE FROM undo_history WHERE rowid IN (
         SELECT rowid FROM undo_history WHERE month = ? ORDER BY rowid DESC LIMIT -1 OFFSET ?
       )`,
      [month, SCHEDULE_HISTORY_LIMIT]
    );
  }

  // 只读取本次操作涉及的日期，只保留变化的记录。历史与排班在同一事务中提交。
  private editSchedule<T>(month: string, dates: string[], label: string, edit: () => T): T {
    const days = [...new Set(dates)]
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || days.some(date => date.slice(0, 7) !== month)) {
      throw new Error('排班日期与当前月份不符，请刷新后重试')
    }
    const snapshot = () => days.flatMap(date => this.getSchedulesByDate(date))
    const changes = (rows: Schedule[], other: Schedule[]) => {
      const byId = new Map(other.map(row => [row.id, JSON.stringify(row)]))
      return rows.filter(row => byId.get(row.id) !== JSON.stringify(row))
    }
    return this.mutate(() => {
      const before = snapshot()
      const result = edit()
      const after = snapshot()
      this.recordScheduleChange(month, label, changes(before, after), changes(after, before));
      return result
    })
  }

  private applyScheduleHistory(month: string, id: string, direction: ScheduleHistoryDirection): void {
    this.mutate(() => {
      const undo = direction === 'undo';
      const entry = this.getScheduleHistoryHead(month, direction);
      if (!entry || entry.id !== id) {
        throw new Error(`${undo ? '撤销' : '重做'}记录已更新，请刷新后重试`);
      }
      const remove = undo ? entry.after : entry.before;
      const restore = undo ? entry.before : entry.after;
      for (const row of remove) {
        if (row.month !== month || JSON.stringify(this.getScheduleById(row.id)) !== JSON.stringify(row)) {
          throw new Error('排班已变化，请刷新后重试');
        }
        this.run('DELETE FROM schedules WHERE id = ?', [row.id]);
      }
      // 先核对整个快照与现有排班的冲突，再原样恢复旧数据中可能存在的同日多班。
      for (const row of restore) {
        if (row.month !== month || row.date.slice(0, 7) !== month || this.getScheduleById(row.id)) {
          throw new Error('原排班无法恢复，请刷新后重试');
        }
        this.assertNoScheduleOnDate(row.personId, row.date);
      }
      for (const row of restore) this.insertSchedule(row);
      // 切换方向时更换请求凭据，防止重做后重复提交旧撤销请求。
      this.run('UPDATE undo_history SET undone = ?, id = ? WHERE id = ?', [boolToInt(undo), generateId(), id]);
    });
  }

  // 配置恢复和直接写入仓库不属于排班页的可撤销操作。
  private mutateWithoutHistory<T>(fn: () => T): T {
    return this.mutate(() => {
      this.run('DELETE FROM undo_history')
      return fn()
    })
  }

  createSchedule(data: CreateSchedule): Schedule {
    return this.mutateWithoutHistory(() => {
      this.assertActiveSchedulingEntities(data.personId, data.shiftId)
      this.assertNoScheduleOnDate(data.personId, data.date)
      const schedule: Schedule = {
        id: generateId(),
        ...data,
        order: data.order ?? 0,
        createdAt: nowIso() as unknown as Date,
        updatedAt: nowIso() as unknown as Date,
      }
      this.insertSchedule(schedule)
      return schedule
    })
  }

  batchCreateSchedules(data: CreateSchedule[]): Schedule[] {
    return this.mutateWithoutHistory(() => data.map((item) => {
      this.assertActiveSchedulingEntities(item.personId, item.shiftId)
      this.assertNoScheduleOnDate(item.personId, item.date)
      const schedule: Schedule = {
        id: generateId(),
        ...item,
        order: item.order ?? 0,
        createdAt: nowIso() as unknown as Date,
        updatedAt: nowIso() as unknown as Date,
      }
      this.insertSchedule(schedule)
      return schedule
    }))
  }

  private insertSchedule(schedule: Schedule) {
    this.run(
      `INSERT OR REPLACE INTO schedules(id, person_id, shift_id, date, month, order_index, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        schedule.id,
        schedule.personId,
        schedule.shiftId,
        schedule.date,
        schedule.month,
        schedule.order || 0,
        parseTimestamp(schedule.createdAt),
        parseTimestamp(schedule.updatedAt),
      ]
    )
  }

  updateSchedule(id: string, data: UpdateSchedule): Schedule {
    return this.mutateWithoutHistory(() => {
      const schedule = this.getScheduleById(id)
      if (!schedule) throw new Error(`排班记录不存在: ${id}`)
      const next = { ...schedule, ...data, updatedAt: nowIso() as unknown as Date }
      this.assertActiveSchedulingEntities(next.personId, next.shiftId)
      this.assertNoScheduleOnDate(next.personId, next.date, id)
      this.insertSchedule(next)
      return next
    })
  }

  deleteSchedule(id: string): boolean {
    return this.mutateWithoutHistory(() => {
      this.run('DELETE FROM schedules WHERE id = ?', [id])
      return true
    })
  }

  batchUpdateSchedules(updates: Array<{ id: string; data: UpdateSchedule }>): Schedule[] {
    return this.mutateWithoutHistory(() => updates.map(({ id, data }) => {
      const schedule = this.getScheduleById(id)
      if (!schedule) throw new Error(`排班记录不存在: ${id}`)
      const next = { ...schedule, ...data, updatedAt: nowIso() as unknown as Date }
      this.assertActiveSchedulingEntities(next.personId, next.shiftId)
      this.assertNoScheduleOnDate(next.personId, next.date, schedule.id)
      this.insertSchedule(next)
      return next
    }))
  }

  private assertActiveSchedulingEntities(personId: string, shiftId?: string): void {
    const person = this.getPersonById(personId)
    if (!person || person.archivedAt) {
      throw new Error('该人员已删除，仅保留历史排班，不可继续排班')
    }
    if (!shiftId) return
    const shift = this.getShiftById(shiftId)
    if (!shift || shift.archivedAt) {
      throw new Error('该班次已删除，仅保留历史排班，不可继续排班')
    }
  }

  private assertNoScheduleOnDate(personId: string, date: string, excludeScheduleId?: string): void {
    const existing = this.getSchedulesByPersonAndDate(personId, date)
    if (hasScheduleOnDate(existing, personId, date, excludeScheduleId)) {
      const personName = this.getPersonById(personId)?.name || '该员工'
      throw new Error(`${personName}在 ${date} 已有排班，不能重复安排`)
    }
  }

  assignShiftToPerson(params: { personId: string; shiftId: string; date: string }) {
    return this.editSchedule(params.date.slice(0, 7), [params.date], '新增排班', () => {
      const { personId, shiftId, date } = params
      this.assertActiveSchedulingEntities(personId, shiftId)
      const existingSchedules = this.getSchedulesByPersonAndDate(personId, date)
      const existing = existingSchedules.find((schedule) => schedule.shiftId === shiftId)
      if (existing) {
        return { outcome: 'same-shift', schedule: existing }
      }
      this.assertNoScheduleOnDate(personId, date)
      const created: Schedule = {
        id: generateId(),
        personId,
        shiftId,
        date,
        month: date.slice(0, 7),
        order: this.getNextCellOrder(date, shiftId),
        createdAt: nowIso() as unknown as Date,
        updatedAt: nowIso() as unknown as Date,
      }
      this.insertSchedule(created)
      return { outcome: 'created', schedule: created }
    })
  }

  private getNextCellOrder(date: string, shiftId: string): number {
    const row = this.get<{ maxOrder: number }>(
      'SELECT MAX(order_index) AS maxOrder FROM schedules WHERE date = ? AND shift_id = ?',
      [date, shiftId]
    )
    return Number(row?.maxOrder || 0) + 1
  }

  removeScheduleByIdentity(personId: string, date: string, shiftId: string): Schedule | null {
    return this.editSchedule(date.slice(0, 7), [date], '删除排班', () => {
      this.assertActiveSchedulingEntities(personId, shiftId)
      const row = this.get<AnyRecord>(
        'SELECT * FROM schedules WHERE person_id = ? AND date = ? AND shift_id = ?',
        [personId, date, shiftId]
      )
      if (!row) return null
      const target = this.toSchedule(row)
      this.run('DELETE FROM schedules WHERE id = ?', [target.id])
      return target
    })
  }

  clearMonthSchedules(month: string, personId?: string): number {
    return this.mutate(() => {
      const allPeople = personId === undefined;
      const before = allPeople ? this.getSchedulesByMonth(month) : this.getSchedulesByPersonAndMonth(personId, month);
      if (!before.length) return 0;
      if (allPeople) {
        this.run('DELETE FROM schedules WHERE month = ?', [month]);
      } else {
        this.run('DELETE FROM schedules WHERE person_id = ? AND month = ?', [personId, month]);
      }
      this.recordScheduleChange(month, allPeople ? CLEAR_MONTH : CLEAR_PERSON_MONTH, before, []);
      return before.length;
    });
  }

  clearPersonMonthSchedules(personId: string, month: string): number {
    return this.clearMonthSchedules(month, personId);
  }

  appendScheduleToCell(params: { personId: string; shiftId: string; date: string; month: string }): Schedule {
    return this.editSchedule(params.month, [params.date], '新增排班', () => {
      const { personId, shiftId, date, month } = params
      this.assertActiveSchedulingEntities(personId, shiftId)
      this.assertNoScheduleOnDate(personId, date)
      const schedule: Schedule = {
        id: generateId(),
        personId,
        shiftId,
        date,
        month,
        order: this.getNextCellOrder(date, shiftId),
        createdAt: nowIso() as unknown as Date,
        updatedAt: nowIso() as unknown as Date,
      }
      this.insertSchedule(schedule)
      return schedule
    })
  }

  insertScheduleIntoCell(params: { personId: string; shiftId: string; date: string; month: string; targetIndex: number }) {
    return this.editSchedule(params.month, [params.date], '插入排班', () => {
      const { personId, shiftId, date, month, targetIndex } = params
      this.assertActiveSchedulingEntities(personId, shiftId)
      this.assertNoScheduleOnDate(personId, date)
      const existingCell = getSchedulesForCell(this.getSchedulesByDate(date), date, shiftId)
      const now = nowIso()
      const created: Schedule = {
        id: generateId(),
        personId,
        shiftId,
        date,
        month,
        order: targetIndex + 1,
        createdAt: now as unknown as Date,
        updatedAt: now as unknown as Date,
      }
      const reordered = [...existingCell]
      reordered.splice(targetIndex, 0, created)
      const updated = reordered.map((schedule, index) => ({
        ...schedule,
        order: index + 1,
        updatedAt: now as unknown as Date,
      }))
      updated.forEach((schedule) => this.insertSchedule(schedule))
      return { created, updated: updated.filter((schedule) => schedule.id !== created.id) }
    })
  }

  reorderSchedulesInCell(params: { personId: string; date: string; shiftId: string; targetIndex: number; schedules: Schedule[] }): Schedule[] | null {
    const { personId, date, shiftId, targetIndex } = params
    const cellList = getSchedulesForCell(this.getSchedulesByDate(date), date, shiftId)
    const fromIndex = cellList.findIndex((schedule) => schedule.personId === personId)
    if (fromIndex < 0 || targetIndex < 0) return null
    const reordered = [...cellList]
    const [moved] = reordered.splice(fromIndex, 1)
    reordered.splice(targetIndex, 0, moved)
    if (reordered.every((row, index) => row.id === cellList[index].id)) return null
    return this.editSchedule(date.slice(0, 7), [date], '调整顺序', () => {
      const updatedAt = nowIso() as unknown as Date
      return reordered.map((schedule, index) => {
        this.assertActiveSchedulingEntities(schedule.personId, shiftId)
        const updated = { ...schedule, order: index + 1, updatedAt }
        this.insertSchedule(updated)
        return updated
      })
    })
  }

  moveScheduleToCell(params: { personId: string; sourceDate: string; sourceShiftId: string; targetDate: string; targetShiftId: string; month: string; targetIndex: number }) {
    return this.editSchedule(params.month, [params.sourceDate, params.targetDate], '移动排班', () => {
      const { personId, sourceDate, sourceShiftId, targetDate, targetShiftId, month, targetIndex } = params
      this.assertActiveSchedulingEntities(personId, sourceShiftId)
      this.assertActiveSchedulingEntities(personId, targetShiftId)
      const now = nowIso()
      const sourceDateSchedules = this.getSchedulesByDate(sourceDate)
      const targetDateSchedules = sourceDate === targetDate ? sourceDateSchedules : this.getSchedulesByDate(targetDate)
      const sourceSchedule = sourceDateSchedules.find(
        (schedule) => schedule.personId === personId && schedule.date === sourceDate && schedule.shiftId === sourceShiftId
      )
      if (!sourceSchedule) throw new Error('排班记录不存在，请刷新后重试')
      this.assertNoScheduleOnDate(personId, targetDate, sourceSchedule.id)
      const targetCellSchedules = getSchedulesForCell(
        targetDateSchedules.filter((schedule) => schedule.id !== sourceSchedule.id),
        targetDate,
        targetShiftId
      )
      const insertIndex = targetIndex >= 0 ? Math.min(targetIndex, targetCellSchedules.length) : targetCellSchedules.length
      if (sourceDate === targetDate && sourceShiftId === targetShiftId) {
        const original = getSchedulesForCell(sourceDateSchedules, sourceDate, sourceShiftId);
        if (original[insertIndex]?.id === sourceSchedule.id) {
          return { movedSchedule: sourceSchedule, updatedSchedules: [], deletedIds: [] };
        }
      }
      const movedSchedule: Schedule = {
        ...sourceSchedule,
        shiftId: targetShiftId,
        date: targetDate,
        month,
        order: insertIndex + 1,
        updatedAt: now as unknown as Date,
      }
      const reorderedTargetCell = [...targetCellSchedules]
      reorderedTargetCell.splice(insertIndex, 0, movedSchedule)
      const updatedSchedules = reorderedTargetCell.map((schedule, index) => ({
        ...schedule,
        order: index + 1,
        updatedAt: now as unknown as Date,
      }))
      updatedSchedules.forEach((schedule) => this.insertSchedule(schedule))
      return {
        movedSchedule: updatedSchedules.find((schedule) => schedule.id === sourceSchedule.id) || movedSchedule,
        updatedSchedules,
        deletedIds: [],
      }
    })
  }

  transferCellSchedules(params: { sourceDate: string; sourceShiftId: string; targetDate: string; targetShiftId: string; month: string; schedules: Schedule[]; mode: 'copy' | 'move' }) {
    return this.editSchedule(params.month, [params.sourceDate, params.targetDate], params.mode === 'copy' ? '整格复制' : '整格移动', () => {
      const { sourceDate, sourceShiftId, targetDate, targetShiftId, month, schedules, mode } = params
      const sourceSchedules = getSchedulesForCell(schedules, sourceDate, sourceShiftId)
      if (sourceSchedules.length === 0) {
        return { createdCount: 0, conflictCount: 0, skippedPersonIds: [], createdSchedules: [], updatedSchedules: [], deletedIds: [] }
      }
      if (mode === 'copy' && sourceDate === targetDate) {
        throw new Error('同一天内不能复制整格排班，请使用移动调整班次')
      }
      const sourceShift = this.getShiftById(sourceShiftId)
      const targetShift = this.getShiftById(targetShiftId)
      if (!sourceShift || sourceShift.archivedAt || !targetShift || targetShift.archivedAt) {
        throw new Error('该班次已删除，仅保留历史排班，不可继续排班')
      }
      ;[...new Set(sourceSchedules.map((schedule) => schedule.personId))].forEach((personId) => {
        this.assertActiveSchedulingEntities(personId, targetShiftId)
      })

      const now = nowIso()
      const sourceDateSchedules = this.getSchedulesByDate(sourceDate)
      const targetDateSchedules = sourceDate === targetDate ? sourceDateSchedules : this.getSchedulesByDate(targetDate)
      const currentSourceSchedules = getSchedulesForCell(sourceDateSchedules, sourceDate, sourceShiftId)
      const currentTargetSchedules = targetDateSchedules.filter(
        (schedule) => schedule.date === targetDate && schedule.shiftId === targetShiftId
      )
      let maxOrder = currentTargetSchedules.reduce((max, schedule) => Math.max(max, schedule.order || 0), 0)
      const targetSchedulesByPersonId = new Map<string, Schedule[]>()
      for (const schedule of targetDateSchedules) {
        const list = targetSchedulesByPersonId.get(schedule.personId) || []
        list.push(schedule)
        targetSchedulesByPersonId.set(schedule.personId, list)
      }
      const targetPersonIds = new Set(currentTargetSchedules.map((schedule) => schedule.personId))
      const createdSchedules: Schedule[] = []
      const updatedSchedules: Schedule[] = []
      const deletedIds: string[] = []
      const skippedPersonIds: string[] = []
      let conflictCount = 0

      for (const source of currentSourceSchedules) {
        const existingTargetSchedules = targetSchedulesByPersonId.get(source.personId) || []
        const hasTargetDateConflict = existingTargetSchedules.some((schedule) => schedule.id !== source.id)
        if (hasTargetDateConflict || targetPersonIds.has(source.personId)) {
          conflictCount++
          skippedPersonIds.push(source.personId)
          continue
        }
        maxOrder++
        if (mode === 'move' && source.date === targetDate) {
          const updatedSchedule = { ...source, shiftId: targetShiftId, month, order: maxOrder, updatedAt: now as unknown as Date }
          this.insertSchedule(updatedSchedule)
          updatedSchedules.push(updatedSchedule)
          targetPersonIds.add(source.personId)
          continue
        }
        const createdSchedule: Schedule = {
          id: generateId(),
          personId: source.personId,
          shiftId: targetShiftId,
          date: targetDate,
          month,
          order: maxOrder,
          createdAt: now as unknown as Date,
          updatedAt: now as unknown as Date,
        }
        this.insertSchedule(createdSchedule)
        createdSchedules.push(createdSchedule)
        targetPersonIds.add(source.personId)
        if (mode === 'move') {
          this.run('DELETE FROM schedules WHERE id = ?', [source.id])
          deletedIds.push(source.id)
        }
      }
      return {
        createdCount: createdSchedules.length + updatedSchedules.length,
        conflictCount,
        skippedPersonIds,
        createdSchedules,
        updatedSchedules,
        deletedIds,
      }
    })
  }

  private getAllHolidayEntries(): HolidayCalendarEntry[] {
    return this.all<AnyRecord>('SELECT * FROM holiday_calendar_entries').map((row) => this.toHolidayEntry(row))
  }

  private getHolidayEntriesByYear(region: HolidayRegion, year: number): HolidayCalendarEntry[] {
    return this.all<AnyRecord>(
      'SELECT * FROM holiday_calendar_entries WHERE region = ? AND year = ?',
      [region, year]
    ).map((row) => this.toHolidayEntry(row))
  }

  private replaceHolidayEntriesForYearAndSource(region: HolidayRegion, year: number, source: HolidaySource, entries: Omit<HolidayCalendarEntry, 'id' | 'createdAt' | 'updatedAt'>[]): HolidayCalendarEntry[] {
    const timestamp = nowIso()
    this.run(
      'DELETE FROM holiday_calendar_entries WHERE region = ? AND year = ? AND source = ?',
      [region, year, source]
    )
    const nextEntries = entries.map((entry) => ({
      id: getEntryId(entry.region, entry.date, entry.source),
      ...entry,
      createdAt: timestamp as unknown as Date,
      updatedAt: timestamp as unknown as Date,
    }))
    nextEntries.forEach((entry) => this.insertHolidayEntry(entry))
    return nextEntries
  }

  private insertHolidayEntry(entry: HolidayCalendarEntry) {
    this.run(
      `INSERT OR REPLACE INTO holiday_calendar_entries(id, date, year, region, name, name_cn, name_en, type, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.id,
        entry.date,
        entry.year,
        entry.region,
        entry.name,
        entry.nameCn,
        entry.nameEn,
        entry.type,
        entry.source,
        parseTimestamp(entry.createdAt),
        parseTimestamp(entry.updatedAt),
      ]
    )
  }

  deleteHolidayEntriesBySource(source: HolidaySource): void {
    this.mutate(() => {
      this.run('DELETE FROM holiday_calendar_entries WHERE source = ?', [source])
    })
  }

  private upsertHolidaySyncState(state: Omit<HolidaySyncState, 'id' | 'createdAt' | 'updatedAt'>): HolidaySyncState {
    const id = getSyncStateId(state.region, state.year)
    const existing = this.get<AnyRecord>('SELECT * FROM holiday_sync_states WHERE id = ?', [id])
    const timestamp = nowIso()
    const nextState: HolidaySyncState = {
      id,
      createdAt: existing ? String(existing.created_at) as unknown as Date : timestamp as unknown as Date,
      ...state,
      updatedAt: timestamp as unknown as Date,
    }
    this.run(
      `INSERT OR REPLACE INTO holiday_sync_states(id, region, year, last_source_url, last_sync_at, last_sync_status, last_sync_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nextState.id,
        nextState.region,
        nextState.year,
        nextState.lastSourceUrl || null,
        toNullableIso(nextState.lastSyncAt),
        nextState.lastSyncStatus || null,
        nextState.lastSyncMessage || null,
        parseTimestamp(nextState.createdAt),
        parseTimestamp(nextState.updatedAt),
      ]
    )
    return nextState
  }

  ensureBuiltinHolidays(): void {
    if (this.builtinEnsured) return
    const payload = BUILTIN_HOLIDAY_PAYLOAD.data
    assertHolidayPayload(payload)
    this.mutate(() => {
      this.deleteHolidayEntriesBySourceWithoutSave('builtin')
      this.replaceHolidayEntriesForYearAndSource(REGION, BUILTIN_HOLIDAY_YEAR, 'builtin', normalizeHolidayEntries(payload, 'builtin'))
      this.builtinEnsured = true
    })
  }

  private deleteHolidayEntriesBySourceWithoutSave(source: HolidaySource): void {
    this.run('DELETE FROM holiday_calendar_entries WHERE source = ?', [source])
  }

  restoreBuiltinHolidays(): void {
    const payload = BUILTIN_HOLIDAY_PAYLOAD.data
    assertHolidayPayload(payload)
    this.mutate(() => {
      this.replaceHolidayEntriesForYearAndSource(REGION, BUILTIN_HOLIDAY_YEAR, 'builtin', normalizeHolidayEntries(payload, 'builtin'))
      this.builtinEnsured = true
    })
  }

  getEffectiveYearDates(region: HolidayRegion, year: number): EffectiveHolidayEntry[] {
    this.ensureBuiltinHolidays()
    const entries = this.getHolidayEntriesByYear(region, year)
    const sourceOrder: HolidaySource[] = ['manual-import', 'remote', 'builtin']
    for (const source of sourceOrder) {
      const bySource = entries.filter((entry) => entry.source === source)
      if (bySource.length > 0) {
        return bySource.map(withDisplay).sort((a, b) => a.date.localeCompare(b.date))
      }
    }
    return []
  }

  getEffectiveMonthDateEntries(region: HolidayRegion, yearMonth: string): Array<[string, EffectiveHolidayEntry]> {
    const year = Number(yearMonth.slice(0, 4))
    return this.getEffectiveYearDates(region, year)
      .filter((entry) => entry.date.startsWith(`${yearMonth}-`))
      .map((entry) => [entry.date, entry])
  }

  importHolidayJson(payload: unknown): { year: number; count: number } {
    assertHolidayPayload(payload)
    return this.mutate(() => {
      this.replaceHolidayEntriesForYearAndSource(payload.region, payload.year, 'manual-import', normalizeHolidayEntries(payload, 'manual-import'))
      return { year: payload.year, count: payload.dates.length }
    })
  }

  async syncYearFromRemote(year: number): Promise<{ year: number; count: number; url: string }> {
    if (!Number.isInteger(year) || year < 2000) {
      throw new Error('节假日年份无效')
    }
    const failures: string[] = []
    let notFoundCount = 0
    let networkLikeFailureCount = 0
    for (const template of HOLIDAY_REMOTE_SOURCE_TEMPLATES) {
      const url = buildHolidayRemoteSourceUrl(template, year)
      try {
        const payload = await fetchJsonWithTimeout(url)
        assertHolidayPayload(payload)
        if (payload.year !== year) {
          throw new Error(`年份不匹配: ${payload.year}`)
        }
        this.mutate(() => {
          this.replaceHolidayEntriesForYearAndSource(REGION, year, 'remote', normalizeHolidayEntries(payload, 'remote'))
          this.upsertHolidaySyncState({
            region: REGION,
            year,
            lastSourceUrl: url,
            lastSyncAt: nowIso() as unknown as Date,
            lastSyncStatus: 'success',
            lastSyncMessage: `同步成功，共 ${payload.dates.length} 条`,
          })
        })
        return { year, count: payload.dates.length, url }
      } catch (error) {
        const message = error instanceof Error ? error.message : '未知错误'
        if (message === 'HTTP 404') notFoundCount += 1
        else if (message === 'Failed to fetch' || message === 'Load failed' || error instanceof DOMException) {
          networkLikeFailureCount += 1
        }
        failures.push(`${url}: ${message}`)
      }
    }
    let message =
      '无法连接节假日数据源。当前可能离线，或远程地址不可访问。请稍后重试，或手动导入 holiday-calendar 格式的 JSON 文件。'
    if (notFoundCount === HOLIDAY_REMOTE_SOURCE_TEMPLATES.length) {
      message = `未找到 ${year} 年节假日数据，远程数据源暂未提供该年份文件。`
    } else if (networkLikeFailureCount > 0) {
      message = '节假日数据源当前不可访问或请求被浏览器拦截。请检查网络连接与远程地址可达性，或稍后重试。'
    }
    this.mutate(() => {
      this.upsertHolidaySyncState({
        region: REGION,
        year,
        lastSyncAt: nowIso() as unknown as Date,
        lastSyncStatus: 'failed',
        lastSyncMessage: failures.join('\n') || message,
      })
    })
    throw new Error(message)
  }

  getHolidayManagementSummary(): HolidayManagementSummary {
    this.ensureBuiltinHolidays()
    const entries = this.getAllHolidayEntries()
    const syncStates = this.all<AnyRecord>('SELECT * FROM holiday_sync_states')
      .map((row) => this.toHolidaySyncState(row))
    const grouped = new Map<string, HolidaySourceSummary>()
    for (const entry of entries) {
      const key = `${entry.year}:${entry.source}`
      const existing = grouped.get(key)
      if (existing) existing.count += 1
      else grouped.set(key, { year: entry.year, source: entry.source, count: 1 })
    }
    return {
      builtinYear: BUILTIN_HOLIDAY_YEAR,
      activeSources: Array.from(grouped.values()).sort(
        (a, b) => b.year - a.year || a.source.localeCompare(b.source)
      ),
      syncStates: syncStates.sort((a, b) => b.year - a.year),
    }
  }

  getHolidayYearStats(region: HolidayRegion, year: number): HolidayYearStats {
    const entries = this.getEffectiveYearDates(region, year)
    const publicHoliday = entries.filter((entry) => entry.type === 'public_holiday').length
    const transferWorkday = entries.filter((entry) => entry.type === 'transfer_workday').length
    return { total: entries.length, publicHoliday, transferWorkday }
  }

  exportConfiguration(includeSchedules: boolean, includeDeletedPeople = false): ExportConfigPayload {
    const peopleData = includeDeletedPeople ? this.getPeople(true) : this.getPeople(false)
    const exportedPersonIds = new Set(peopleData.map((person) => person.id))
    const schedules = includeSchedules
      ? this.getAllSchedules()
        .filter((schedule) => includeDeletedPeople || exportedPersonIds.has(schedule.personId))
        .map((schedule) => ({
          ...schedule,
          createdAt: parseTimestamp(schedule.createdAt),
          updatedAt: parseTimestamp(schedule.updatedAt),
        }))
      : undefined

    return {
      version: '2.0',
      timestamp: nowIso(),
      data: {
        people: peopleData,
        shifts: this.getShifts(true),
        extraRestConfigs: this.getExtraRestConfigs(),
        schedules,
      },
    }
  }

  importConfiguration(rawData: ImportedConfigData, options: ImportOptions): void {
    assertImportPayload({ data: rawData });
    const { data } = validateImportData(rawData);
    this.mutateWithoutHistory(() => {
      if (options.replaceAllBeforeImport) {
        this.run('DELETE FROM schedules')
        this.run('DELETE FROM people')
        this.run('DELETE FROM extra_rest_configs')
        this.run('DELETE FROM shifts')
      }

      const importedPersonIds = new Set<string>()
      const importedShiftIds = new Set<string>()

      for (const person of data.people) {
        if (!person.id || !person.name) continue
        const isArchived = Boolean(person.archivedAt)
        if (isArchived && !options.importArchivedPeople && !person.__generatedPlaceholder) continue;
        const nextPerson: Person = {
          id: person.id,
          name: person.name,
          color: person.color || '#409EFF',
          baseRestDays: typeof person.baseRestDays === 'number' ? person.baseRestDays : 0,
          order: typeof person.order === 'number' ? person.order : undefined,
          createdAt: parseTimestamp(person.createdAt) as unknown as Date,
          updatedAt: nowIso() as unknown as Date,
          archivedAt: person.archivedAt ? (parseTimestamp(person.archivedAt) as unknown as Date) : null,
        }
        this.insertPerson(nextPerson)
        importedPersonIds.add(nextPerson.id)
      }

      const { shifts, shiftIdMap } = normalizeImportedShifts(data.shifts)
      for (const shift of shifts) {
        this.insertShift({
          ...shift,
          createdAt: parseTimestamp(shift.createdAt) as unknown as Date,
          updatedAt: nowIso() as unknown as Date,
          archivedAt: shift.archivedAt ? (parseTimestamp(shift.archivedAt) as unknown as Date) : null,
        })
        importedShiftIds.add(shift.id)
      }

      for (const config of data.extraRestConfigs || []) {
        if (!config.id || typeof config.year !== 'number' || typeof config.month !== 'number') continue
        this.insertExtraRestConfig({
          id: config.id,
          year: config.year,
          month: config.month,
          extraRestDays: typeof config.extraRestDays === 'number' ? config.extraRestDays : 0,
          createdAt: parseTimestamp(config.createdAt) as unknown as Date,
          updatedAt: nowIso() as unknown as Date,
        })
      }

      const importedScheduleMap = new Map<string, ImportedScheduleRecord>()
      for (const schedule of data.schedules || []) {
        if (!schedule.id || !schedule.personId || !schedule.shiftId || !schedule.date) continue
        if (!options.importArchivedPeople && !importedPersonIds.has(schedule.personId)) continue
        const mappedShiftId = shiftIdMap.get(schedule.shiftId) || schedule.shiftId
        if (!importedShiftIds.has(mappedShiftId)) continue
        importedScheduleMap.set(getScheduleSlotKey(schedule.personId, schedule.date, mappedShiftId), {
          ...schedule,
          shiftId: mappedShiftId,
        })
      }

      for (const schedule of importedScheduleMap.values()) {
        const existing = this.getSchedulesByPersonAndDate(schedule.personId, schedule.date)
          .find((item) => item.shiftId === schedule.shiftId)
        if (existing && existing.id !== schedule.id) {
          this.run('DELETE FROM schedules WHERE id = ?', [existing.id])
        }
        this.assertNoScheduleOnDate(schedule.personId, schedule.date, schedule.id)
        this.insertSchedule({
          id: schedule.id,
          personId: schedule.personId,
          shiftId: schedule.shiftId,
          date: schedule.date,
          month: schedule.month || schedule.date.slice(0, 7),
          order: typeof schedule.order === 'number' ? schedule.order : 0,
          createdAt: parseTimestamp(schedule.createdAt) as unknown as Date,
          updatedAt: parseTimestamp(schedule.updatedAt) as unknown as Date,
        })
      }
      this.insertDefaultShiftsIfEmpty()
    })
  }

  reinitialize(options: { resetPassword?: boolean } = {}) {
    this.mutateWithoutHistory(() => {
      this.run('DELETE FROM schedules')
      this.run('DELETE FROM people')
      this.run('DELETE FROM extra_rest_configs')
      this.run('DELETE FROM shifts')
      this.run('DELETE FROM holiday_calendar_entries')
      this.run('DELETE FROM holiday_sync_states')
      this.builtinEnsured = false
      this.insertDefaultShiftsIfEmpty()
      if (options.resetPassword) {
        this.run('DELETE FROM auth_credentials WHERE key = ?', ['password_hash'])
      }
      this.invalidateSessions()
    })
    return { success: true }
  }

  getSettings() {
    const rows = this.all<{ key: string; value: string }>('SELECT key, value FROM app_settings')
    return Object.fromEntries(rows.map((row) => {
      try {
        return [row.key, JSON.parse(row.value)]
      } catch {
        return [row.key, row.value]
      }
    }))
  }

  updateSettings(partial: Record<string, unknown>) {
    this.mutate(() => {
      for (const [key, value] of Object.entries(partial)) {
        this.run(
          `INSERT INTO app_settings(key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          [key, JSON.stringify(value), nowIso()]
        )
      }
    })
    return this.getSettings()
  }

  private compareVersions(a: string, b: string): number {
    const normalize = (value: string) =>
      value.replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0)
    const left = normalize(a)
    const right = normalize(b)
    const length = Math.max(left.length, right.length)
    for (let index = 0; index < length; index++) {
      const diff = (left[index] || 0) - (right[index] || 0)
      if (diff !== 0) return diff
    }
    return 0
  }

  async checkForUpdates(currentVersion: string) {
    const response = await fetch('https://api.github.com/repos/Saxon-Liu/ban/releases/latest', {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'ban-schedule-management',
      },
    })
    if (!response.ok) {
      throw new Error(`检查更新失败: HTTP ${response.status}`)
    }
    const release = await response.json() as {
      tag_name?: string
      name?: string
      html_url?: string
      published_at?: string
      body?: string
      assets?: Array<{ name: string; browser_download_url: string; size: number }>
    }
    const latestVersion = release.tag_name || release.name || currentVersion
    const portableAsset = (release.assets || []).find((asset) => /portable\.exe$/i.test(asset.name))
    return {
      currentVersion,
      latestVersion,
      hasUpdate: this.compareVersions(latestVersion, currentVersion) > 0,
      releaseDate: release.published_at || '',
      releaseNotes: release.body || '',
      releaseUrl: release.html_url || '',
      downloadUrl: portableAsset?.browser_download_url || release.html_url || '',
      assetName: portableAsset?.name || '',
      assetSize: portableAsset?.size || 0,
    }
  }
}
