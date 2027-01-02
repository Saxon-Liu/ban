<template>
  <div class="schedule-page">
    <el-card>
      <template #header>
        <div class="page-header">
          <div class="header-title">
            <span>排班管理</span>
            <el-radio-group v-model="activeView" :disabled="navigationBlocked">
              <el-radio-button label="table">按日期</el-radio-button>
              <el-radio-button label="person">按人员</el-radio-button>
            </el-radio-group>
          </div>

          <div class="header-actions">
            <el-button
              v-if="historyReadFailed"
              type="warning"
              plain
              :disabled="actionsBlocked"
              @click="refreshHistory"
            >
              重试读取排班历史
            </el-button>
            <template v-else>
              <el-tooltip
                v-for="action in historyActions"
                :key="action.direction"
                placement="bottom"
                :trigger="['hover', 'focus']"
                :trigger-keys="[]"
                :show-after="150"
                :hide-after="0"
                :enterable="false"
                :disabled="Boolean(runningAction)"
              >
                <template #content>
                  <div class="undo-hint">
                    <strong v-if="action.entry">{{ action.name }}{{ action.entry.label }}</strong>
                    <div>{{ action.hint }}</div>
                    <div>每月保留最近 {{ SCHEDULE_HISTORY_LIMIT }} 步 · Ctrl + {{ action.key }}</div>
                  </div>
                </template>
                <el-button
                  :aria-keyshortcuts="'Control+' + action.key"
                  :aria-description="action.hint"
                  :disabled="!action.entry || actionsBlocked"
                  :loading="runningAction === action.direction"
                  @click="handleHistory(action.direction)"
                >
                  <template #icon>
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.4"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path
                        d="M8 3 2.5 8.5 8 14 M3 8.5h12a6 6 0 0 1 0 12H10"
                        :transform="action.direction === 'redo' ? 'translate(24 0) scale(-1 1)' : undefined"
                      />
                    </svg>
                  </template>
                  {{ action.name }}
                </el-button>
              </el-tooltip>
            </template>

            <div class="month-navigation" role="group" aria-label="月份切换">
              <el-tooltip content="上一月" placement="top">
                <el-button
                  circle
                  size="small"
                  :icon="ArrowLeft"
                  aria-label="上一月"
                  :disabled="navigationBlocked"
                  @click="jumpToMonth(-1)"
                />
              </el-tooltip>
              <el-date-picker
                v-model="currentMonth"
                type="month"
                placeholder="选择月份"
                format="YYYY年MM月"
                value-format="YYYY-MM"
                @change="handleMonthChange"
                :editable="false"
                :disabled="navigationBlocked"
                :clearable="false"
                style="width: 130px"
              />
              <el-tooltip content="下一月" placement="top">
                <el-button
                  circle
                  size="small"
                  :icon="ArrowRight"
                  aria-label="下一月"
                  :disabled="navigationBlocked"
                  @click="jumpToMonth(1)"
                />
              </el-tooltip>
            </div>

            <el-button
              type="primary"
              @click="handleExport"
              :loading="exportLoading"
            >
              <el-icon>
                <Download />
              </el-icon>
              导出Excel
            </el-button>

            <el-tooltip content="清空当月排班" placement="top">
              <el-button
                type="danger"
                plain
                @click="handleClearCurrentMonth"
                aria-label="清空当月排班"
                :disabled="actionsBlocked"
                :icon="Delete"
              >
              </el-button>
            </el-tooltip>
          </div>
        </div>
      </template>
      <el-result v-if="currentView?.loadError" icon="warning" :title="currentView.loadError" role="alert">
        <template #extra>
          <el-button type="primary" :loading="currentView.busy" @click="currentView.loadData()">
            重新加载
          </el-button>
        </template>
      </el-result>
      <transition name="fade" mode="out-in">
        <ScheduleTableView
          v-if="isTableView"
          ref="tableViewRef"
          key="table"
          :current-month="currentMonth"
          :inert="Boolean(runningAction) || undefined"
          @update:current-month="handleMonthChange"
          @schedules-changed="handleSchedulesChanged"
        />
        <PersonCalendarView
          v-else
          ref="personViewRef"
          key="person"
          :current-month="currentMonth"
          :inert="Boolean(runningAction) || undefined"
          @update:current-month="handleMonthChange"
          @schedules-changed="handleSchedulesChanged"
        />
      </transition>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { computed, h, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from "element-plus";
import {
  Download,
  Delete,
  ArrowLeft,
  ArrowRight,
} from "@element-plus/icons-vue";
import ScheduleTableView from "./views/ScheduleTableView.vue";
import PersonCalendarView from "./views/PersonCalendarView.vue";
import { getCurrentMonth, getNextMonth } from "@/utils";
import { excelExportService, scheduleService } from "@/services";
import { repositories } from "@/repositories";
import type { ScheduleHistoryDirection, ScheduleUndoEntry } from '@/types';
import { SCHEDULE_HISTORY_LIMIT } from '@/utils/constants';
import { showScheduleSuccess } from '@/utils/scheduleMessage';
import dayjs from "dayjs";

type ViewMode = "table" | "person";

const LAST_VIEWED_MONTH_KEY = "schedule_last_viewed_month";
const getInitialMonth = () => {
  if (typeof window === "undefined") {
    return getNextMonth(getCurrentMonth());
  }
  const saved = window.localStorage.getItem(LAST_VIEWED_MONTH_KEY);
  return saved || getNextMonth(getCurrentMonth());
};

const activeView = ref<ViewMode>("table");
const tableViewRef = ref<InstanceType<typeof ScheduleTableView> | null>(null);
const personViewRef = ref<InstanceType<typeof PersonCalendarView> | null>(null);
const currentMonth = ref<string | null>(getInitialMonth());
const exportLoading = ref(false);
const clearingSchedules = ref(false);

const isTableView = computed(() => activeView.value === "table");

const currentView = computed(() => isTableView.value ? tableViewRef.value : personViewRef.value);
const history = ref<Record<ScheduleHistoryDirection, ScheduleUndoEntry | null>>({ undo: null, redo: null });
const historyReadFailed = ref(false);
const confirmingHistory = ref(false);
const runningAction = ref<ScheduleHistoryDirection | null>(null);
const navigationBlocked = computed(() => Boolean(currentView.value?.busy || clearingSchedules.value || runningAction.value));
const actionsBlocked = computed(() =>
  navigationBlocked.value || !currentView.value || Boolean(currentView.value.loadError) || confirmingHistory.value
);
const historyControls = [
  { direction: 'undo', name: '撤销', key: 'Z' },
  { direction: 'redo', name: '重做', key: 'Y' },
] as const;

const describeEffect = (entry: ScheduleUndoEntry, direction: ScheduleHistoryDirection, hiddenIds: string[]) => {
  const view = currentView.value;
  if (!view) return '';
  const { personIds, before, after, clearedCount } = entry;
  // 预览空间有限，优先列出当前日历看不到的人员。
  const previewIds = new Set([...hiddenIds, ...personIds]);
  const names = Array.from(previewIds).slice(0, 3).map(view.getPersonName).join('、');
  const people = personIds.length > 3 ? `${names}等 ${personIds.length} 人` : names;
  const cell = ({ date, shiftId }: NonNullable<ScheduleUndoEntry['before']>) =>
    `${dayjs(date).format('M月D日')}的${view.getShiftName(shiftId)}`;
  const undo = direction === 'undo';
  if (clearedCount) {
    const scope = before ? cell(before) : `${dayjs(currentMonth.value).format('M月')}的 ${clearedCount} 条排班`;
    return `${undo ? '恢复' : '清空'}${people} ${scope}`;
  }
  if (before && after) {
    if (before.date === after.date && before.shiftId === after.shiftId) {
      return `${undo ? '恢复' : '调整'} ${cell(before)}人员顺序（${people}）`;
    }
    return undo
      ? `把${people}从 ${cell(after)}调回 ${cell(before)}`
      : `把${people}从 ${cell(before)}调到 ${cell(after)}`;
  }
  const target = undo ? before : after;
  const source = undo ? after : before;
  if (target) return `恢复${people} ${cell(target)}`;
  return source ? `移除${people} ${cell(source)}` : '';
};

const historyActions = computed(() => historyControls.map(control => {
  const entry = history.value[control.direction];
  const selected = isTableView.value ? undefined : personViewRef.value?.selectedPersonIds;
  const hiddenIds = selected && entry ? entry.personIds.filter(id => !selected.includes(id)) : [];
  const effect = entry ? describeEffect(entry, control.direction, hiddenIds) : '';
  const hint = effect ? `将${effect}` : `本月暂无可${control.name}的操作`;
  return { ...control, entry, effect, hint, hasHiddenPeople: hiddenIds.length > 0 };
}));

let historyRequest = 0;
let localSteps = { undo: 0, redo: 0 };
let historyConfirmed = false;
const refreshHistory = async () => {
  const request = ++historyRequest;
  const month = currentMonth.value;
  history.value = { undo: null, redo: null };
  historyReadFailed.value = false;
  if (!month) return;
  try {
    const [undo, redo] = await Promise.all([scheduleService.getUndo(month), scheduleService.getRedo(month)]);
    if (request === historyRequest && month === currentMonth.value) history.value = { undo, redo };
  } catch (error) {
    if (request !== historyRequest || month !== currentMonth.value) return;
    console.error('读取排班历史失败', error);
    historyReadFailed.value = true;
    ElMessage.error('排班历史读取失败，请重试');
  }
};

watch(currentMonth, () => {
  localSteps = { undo: 0, redo: 0 };
  historyConfirmed = false;
  void refreshHistory();
}, { immediate: true, flush: 'sync' });

// 只计算本次进入该月后的实际编辑，回退到更早的记录时再确认。
const handleSchedulesChanged = (month: string) => {
  if (month !== currentMonth.value) return;
  localSteps.undo++;
  localSteps.redo = 0;
  return refreshHistory();
};

const handleHistory = async (direction: ScheduleHistoryDirection) => {
  const month = currentMonth.value;
  const view = currentView.value;
  const action = historyActions.value.find(item => item.direction === direction);
  if (!month || !view || !action?.entry || !action.effect || actionsBlocked.value) return;
  const { name, entry, hasHiddenPeople, effect } = action;

  const previousVisit = !historyConfirmed && localSteps[direction] === 0;
  if (previousVisit || hasHiddenPeople || (direction === 'redo' && entry.clearedCount)) {
    confirmingHistory.value = true;
    const monthLabel = dayjs(month).format('YYYY年M月');
    const hiddenNotice = hasHiddenPeople ? `本次${name}涉及当前日历未显示的人员。` : '';
    const description = `${hiddenNotice}将${effect}，是否继续？`;
    const message = entry.personIds.length > 3
      ? h('div', [
          h('p', description),
          h('div', { style: { maxHeight: '30vh', overflowY: 'auto', overflowWrap: 'anywhere' } },
            `涉及人员：${entry.personIds.map(view.getPersonName).join('、')}`),
        ])
      : description;
    try {
      await ElMessageBox.confirm(message, `确认${name} ${monthLabel} 的${entry.label}`, {
        confirmButtonText: `确认${name}`, cancelButtonText: '取消', type: 'warning',
      });
    } catch {
      return;
    } finally {
      confirmingHistory.value = false;
    }
    if (month !== currentMonth.value || view !== currentView.value || entry.id !== history.value[direction]?.id || actionsBlocked.value) return;
  }

  runningAction.value = direction;
  try {
    await scheduleService[direction](month, entry.id);
    if (month !== currentMonth.value || view !== currentView.value) return;
    if (previousVisit) historyConfirmed = true;
    if (!historyConfirmed) {
      localSteps[direction]--;
      localSteps[direction === 'undo' ? 'redo' : 'undo']++;
    }
    await Promise.all([view.loadData(`${name}已完成，页面刷新失败`), refreshHistory()]);
    if (!view.loadError && !historyReadFailed.value) showScheduleSuccess(`已${effect}`);
  } catch (error) {
    console.error(`${name}排班失败`, error);
    ElMessage.error(`${name}失败，请核对排班后重试`);
    await refreshHistory();
  } finally {
    runningAction.value = null;
  }
};

const handleHistoryShortcut = (event: KeyboardEvent) => {
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
  if (event.defaultPrevented || event.isComposing || event.repeat || actionsBlocked.value) return;
  const control = historyControls.find(item => item.key === event.key.toUpperCase());
  if (!control || !history.value[control.direction]) return;
  const target = event.target;
  // 切换视图后焦点留在单选按钮上，文本编辑控件保留原生撤销和重做。
  if (target instanceof HTMLElement && (target.isContentEditable ||
    target.closest('input:not([type="radio"]):not([type="checkbox"]), textarea, select, [role="textbox"]'))) return;
  if (currentView.value?.dialogOpen || document.body.classList.contains('el-popup-parent--hidden')) return;
  if (document.querySelector('[aria-expanded="true"][role="combobox"], .el-picker__popper[aria-hidden="false"]')) return;

  event.preventDefault();
  void handleHistory(control.direction);
};

onMounted(() => window.addEventListener('keydown', handleHistoryShortcut));
onBeforeUnmount(() => window.removeEventListener('keydown', handleHistoryShortcut));

const handleMonthChange = async (val: string | null) => {
  if (!val) return;
  currentMonth.value = val;
  if (typeof window !== "undefined") {
    window.localStorage.setItem(LAST_VIEWED_MONTH_KEY, val);
  }
};

const jumpToMonth = (delta: number) => {
  if (!currentMonth.value) return;
  const target = dayjs(`${currentMonth.value}-01`)
    .add(delta, "month")
    .format("YYYY-MM");
  handleMonthChange(target);
};

const handleExport = async () => {
  if (exportLoading.value) return;
  if (!currentMonth.value) {
    ElMessage.warning("请选择要导出的月份");
    return;
  }

  exportLoading.value = true;
  try {
    const [peopleData, shiftData, scheduleData] = await Promise.all([
      repositories.people.getAllIncludingArchived(),
      repositories.shifts.getAllIncludingArchived(),
      repositories.schedules.getByMonth(currentMonth.value),
    ]);

    const blob = await excelExportService.exportMonthlySchedule(
      currentMonth.value,
      shiftData,
      peopleData,
      scheduleData
    );

    const result = await excelExportService.downloadExcel(
      blob,
      `${currentMonth.value}排班表.xlsx`
    );
    if (!result.saved) {
      return;
    }
    ElMessage.success(
      result.filePath ? `已导出到 ${result.filePath}` : "Excel导出成功"
    );
  } catch (error) {
    console.error("导出Excel失败:", error);
    ElMessage.error("导出Excel失败，请稍后重试");
  } finally {
    exportLoading.value = false;
  }
};

const handleClearCurrentMonth = async () => {
  if (actionsBlocked.value) return;
  const month = currentMonth.value;
  if (!month) {
    ElMessage.warning("请选择要清空的月份");
    return;
  }

  const count = currentView.value?.scheduleCount;
  if (!count) {
    ElMessage.info('当前月份暂无排班数据');
    return;
  }
  clearingSchedules.value = true;
  let clearError: unknown = null;
  let clearedCount = 0;
  try {
    const confirmMessage = `确认清空 ${dayjs(month).format('YYYY年M月')} 所有人的 ${count} 条排班？清空后可以撤销。`;
    await ElMessageBox.confirm(confirmMessage, "清空排班确认", {
      confirmButtonText: '确认清空',
      cancelButtonText: "取消",
      type: "warning",
      confirmButtonClass: "el-button--danger",
      cancelButtonClass: "el-button--primary",
      beforeClose: async (action, instance, done) => {
        if (action !== "confirm") {
          done();
          return;
        }

        const previousText = instance.confirmButtonText;
        instance.confirmButtonLoading = true;
        instance.confirmButtonText = "清除中...";
        try {
          clearedCount = await scheduleService.clearMonthSchedules(month);
        } catch (error) {
          clearError = error;
        } finally {
          instance.confirmButtonLoading = false;
          instance.confirmButtonText = previousText;
          done();
        }
      },
    });
  } catch {
    clearingSchedules.value = false;
    return;
  }

  try {
    if (clearError) {
      throw clearError;
    }

    if (clearedCount === 0) {
      ElMessage.info('当前月份暂无排班数据');
      return;
    }

    await Promise.all([currentView.value?.loadData('清空已完成，页面刷新失败'), handleSchedulesChanged(month)]);
    if (!currentView.value?.loadError) showScheduleSuccess(`已清空当月 ${clearedCount} 条排班，可撤销`);
  } catch (error) {
    console.error("清除排班失败", error);
    ElMessage.error("清除排班失败，请稍后重试");
  } finally {
    clearingSchedules.value = false;
  }
};
</script>

<style lang="scss" scoped>
:global(.schedule-edit-success) {
  pointer-events: none;
}

.undo-hint {
  max-width: 320px;
  overflow-wrap: anywhere;
}

.schedule-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;

  .page-header {
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    .header-title {
      display: flex;
      align-items: center;
      gap: 20px;
    }
  }

  .header-actions {
    display: flex;
    flex-wrap: wrap;
    row-gap: 8px;
    align-items: center;
  }

  .month-navigation {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-inline: 16px;
  }
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
