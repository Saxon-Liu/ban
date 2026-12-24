import type { HolidayCalendarEntry, HolidaySource, HolidaySyncState } from '@/types'

export type EffectiveHolidayEntry = HolidayCalendarEntry & {
  label: string
  marker: '休' | '班'
  typeLabel: string
}

export type HolidaySourceSummary = {
  year: number
  source: HolidaySource
  count: number
}

export type HolidayManagementSummary = {
  builtinYear: number
  activeSources: HolidaySourceSummary[]
  syncStates: HolidaySyncState[]
}

export type HolidayYearStats = {
  total: number
  publicHoliday: number
  transferWorkday: number
}
