import type { Schedule } from '@/types'
import { scheduleService } from '@/api'

export interface MoveScheduleToCellResult {
  movedSchedule: Schedule
  updatedSchedules: Schedule[]
  deletedIds: string[]
}

export interface TransferCellSchedulesResult {
  createdCount: number
  conflictCount: number
  skippedPersonIds: string[]
  createdSchedules: Schedule[]
  updatedSchedules: Schedule[]
  deletedIds: string[]
}

export { scheduleService }
