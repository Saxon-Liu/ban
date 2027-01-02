import { computed, ref } from 'vue'
import type { Person, Schedule, Shift } from '@/types'
import { getIdDisplaySuffix } from '@/utils/common';

export function useScheduleViewData() {
  const people = ref<Person[]>([])
  const shifts = ref<Shift[]>([])
  const schedules = ref<Schedule[]>([])
  const loading = ref(false)
  const loadError = ref('');

  const activePeople = computed(() =>
    people.value.filter((person) => !person.archivedAt)
  )

  const personMap = computed(() => {
    const map = new Map<string, Person>()
    people.value.forEach((person) => map.set(person.id, person))
    return map
  })

  const shiftMap = computed(() => {
    const map = new Map<string, Shift>()
    shifts.value.forEach((shift) => map.set(shift.id, shift))
    return map
  })

  const activeShifts = computed(() =>
    shifts.value.filter((shift) => !shift.archivedAt)
  )

  const shiftNameCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const shift of activeShifts.value) {
      const name = shift.name.trim();
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  });

  const getShiftName = (shiftId: string) => {
    const shift = shiftMap.value.get(shiftId);
    if (!shift) return '未知班次';
    if ((shiftNameCounts.value.get(shift.name.trim()) ?? 0) <= 1) return shift.name;
    return `${shift.name} (${getIdDisplaySuffix(shift.id)})`;
  };

  const visibleShifts = computed(() => {
    const usedShiftIds = new Set(schedules.value.map((schedule) => schedule.shiftId))
    return shifts.value.filter(
      (shift) => !shift.archivedAt || usedShiftIds.has(shift.id)
    )
  })

  const schedulesByPersonId = computed(() => {
    const map = new Map<string, Schedule[]>()
    for (const schedule of schedules.value) {
      const personSchedules = map.get(schedule.personId)
      if (personSchedules) {
        personSchedules.push(schedule)
      } else {
        map.set(schedule.personId, [schedule])
      }
    }
    return map
  })

  const isPersonArchived = (personId: string) =>
    Boolean(personMap.value.get(personId)?.archivedAt)

  const isShiftArchived = (shiftId: string) =>
    Boolean(shiftMap.value.get(shiftId)?.archivedAt)

  const isScheduleEditable = (personId: string, shiftId: string) =>
    !isPersonArchived(personId) && !isShiftArchived(shiftId)

  const mergeSchedules = (...items: Schedule[]) => {
    const map = new Map(schedules.value.map((schedule) => [schedule.id, schedule]))
    for (const item of items) {
      map.set(item.id, item)
    }
    schedules.value = Array.from(map.values())
  }

  const replaceSchedules = (updatedSchedules: Schedule[]) => {
    if (updatedSchedules.length === 0) return
    const map = new Map(updatedSchedules.map((schedule) => [schedule.id, schedule]))
    schedules.value = schedules.value.map((schedule) => map.get(schedule.id) || schedule)
  }

  const removeSchedulesByIds = (ids: string[]) => {
    if (ids.length === 0) return
    const deletedIds = new Set(ids)
    schedules.value = schedules.value.filter((schedule) => !deletedIds.has(schedule.id))
  }

  return {
    activePeople,
    activeShifts,
    getShiftName,
    isPersonArchived,
    isScheduleEditable,
    isShiftArchived,
    loading,
    loadError,
    mergeSchedules,
    people,
    personMap,
    removeSchedulesByIds,
    replaceSchedules,
    schedules,
    schedulesByPersonId,
    shiftMap,
    shifts,
    visibleShifts,
  }
}
