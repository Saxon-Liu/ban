import type { Person, Schedule, Shift } from '../src/types'

export type ScheduleRuleId = 'missing-schedule' | 'multiple-shifts-per-day'
export type ScheduleRuleSeverity = 'warning' | 'error'

export interface ScheduleRuleFinding {
  ruleId: ScheduleRuleId
  severity: ScheduleRuleSeverity
  date: string
  personId: string
  personName: string
  shiftIds: string[]
  shiftNames: string[]
}

export interface ScheduleRuleContext {
  month: string
  people: Person[]
  shifts: Shift[]
  schedules: Schedule[]
}

export interface ScheduleRuleDefinition {
  id: ScheduleRuleId
  label: string
  defaultSeverity: ScheduleRuleSeverity
  evaluate(context: ScheduleRuleContext): ScheduleRuleFinding[]
}

export type ScheduleRuleOverrides = Partial<
  Record<ScheduleRuleId, { enabled?: boolean; severity?: ScheduleRuleSeverity }>
>

function getDatesInMonth(month: string): string[] {
  const match = /^(\d{4})-(\d{2})$/.exec(month)
  if (!match) return []
  const year = Number(match[1])
  const monthNumber = Number(match[2])
  if (monthNumber < 1 || monthNumber > 12) return []
  const lastDay = new Date(year, monthNumber, 0).getDate()
  return Array.from({ length: lastDay }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`)
}

function getActivePeople(context: ScheduleRuleContext): Person[] {
  return context.people.filter((person) => !person.archivedAt)
}

const missingScheduleRule: ScheduleRuleDefinition = {
  id: 'missing-schedule',
  label: '未排班',
  defaultSeverity: 'warning',
  evaluate(context) {
    const scheduledKeys = new Set<string>()
    for (const schedule of context.schedules) {
      if (!schedule.date.startsWith(`${context.month}-`)) continue
      scheduledKeys.add(`${schedule.personId}::${schedule.date}`)
    }
    const activePeople = getActivePeople(context)
    const findings: ScheduleRuleFinding[] = []
    for (const date of getDatesInMonth(context.month)) {
      for (const person of activePeople) {
        if (scheduledKeys.has(`${person.id}::${date}`)) continue
        findings.push({
          ruleId: this.id,
          severity: this.defaultSeverity,
          date,
          personId: person.id,
          personName: person.name,
          shiftIds: [],
          shiftNames: [],
        })
      }
    }
    return findings
  },
}

const multipleShiftsRule: ScheduleRuleDefinition = {
  id: 'multiple-shifts-per-day',
  label: '同日多班',
  defaultSeverity: 'error',
  evaluate(context) {
    const peopleById = new Map(getActivePeople(context).map((person) => [person.id, person]))
    const shiftsById = new Map(context.shifts.map((shift) => [shift.id, shift]))
    const grouped = new Map<string, Schedule[]>()
    for (const schedule of context.schedules) {
      if (!schedule.date.startsWith(`${context.month}-`) || !peopleById.has(schedule.personId)) continue
      const key = `${schedule.personId}::${schedule.date}`
      const group = grouped.get(key)
      if (group) group.push(schedule)
      else grouped.set(key, [schedule])
    }

    const findings: ScheduleRuleFinding[] = []
    for (const group of grouped.values()) {
      const shiftIds = [...new Set(group.map((schedule) => schedule.shiftId))]
      if (shiftIds.length < 2) continue
      const person = peopleById.get(group[0].personId)!
      findings.push({
        ruleId: this.id,
        severity: this.defaultSeverity,
        date: group[0].date,
        personId: person.id,
        personName: person.name,
        shiftIds,
        shiftNames: shiftIds.map((id) => shiftsById.get(id)?.name || '未知班次'),
      })
    }
    return findings.sort((a, b) => a.date.localeCompare(b.date) || a.personName.localeCompare(b.personName))
  },
}

/**
 * Central registry for schedule checks. New built-in or user-defined rules can be added here
 * without duplicating date/person grouping logic across pages or persistence code.
 */
export const SCHEDULE_RULES: readonly ScheduleRuleDefinition[] = [
  missingScheduleRule,
  multipleShiftsRule,
]

export const DEFAULT_SCHEDULE_RULE_OVERRIDES: ScheduleRuleOverrides = {
  'missing-schedule': { enabled: true },
  'multiple-shifts-per-day': { enabled: true },
}

export function evaluateScheduleRules(
  context: ScheduleRuleContext,
  overrides: ScheduleRuleOverrides = DEFAULT_SCHEDULE_RULE_OVERRIDES
): ScheduleRuleFinding[] {
  return SCHEDULE_RULES
    .filter((rule) => overrides[rule.id]?.enabled !== false)
    .flatMap((rule) => rule.evaluate(context).map((finding) => ({
      ...finding,
      severity: overrides[rule.id]?.severity || rule.defaultSeverity,
    })))
    .sort((a, b) => a.date.localeCompare(b.date) || a.ruleId.localeCompare(b.ruleId) || a.personName.localeCompare(b.personName))
}

export function isScheduleSlotAssigned(
  schedules: Schedule[],
  personId: string,
  date: string,
  shiftId: string,
  excludeScheduleId?: string
): boolean {
  return schedules.some((schedule) =>
    schedule.personId === personId &&
    schedule.date === date &&
    schedule.shiftId === shiftId &&
    schedule.id !== excludeScheduleId
  )
}
