<template>
  <div ref="dashboardElement" class="dashboard-page">
    <div v-if="layoutMode === 'single-column'" class="dashboard-tabs-container">
      <el-tabs v-model="activeTab" type="border-card" class="dashboard-tabs">
        <el-tab-pane label="人员管理" name="people">
          <div class="tab-content-wrapper">
            <PeoplePage ref="peoplePage" />
          </div>
        </el-tab-pane>
        <el-tab-pane label="班次管理" name="shifts">
          <div class="tab-content-wrapper">
            <ShiftsPage />
          </div>
        </el-tab-pane>
        <el-tab-pane label="补休管理" name="extraRest">
          <div class="tab-content-wrapper">
            <ExtraRestPage @saved="refreshPeople" />
          </div>
        </el-tab-pane>
        <el-tab-pane label="配置管理" name="config">
          <div class="tab-content-wrapper">
            <ConfigPage />
          </div>
        </el-tab-pane>
      </el-tabs>
    </div>

    <div v-else-if="layoutMode === 'two-column-tabs'" class="dashboard-column-layout">
      <section class="dashboard-column">
        <el-tabs v-model="leftColumnTab" type="border-card" class="column-tabs">
          <el-tab-pane label="人员管理" name="people">
            <div class="column-panel"><PeoplePage ref="peoplePage" /></div>
          </el-tab-pane>
          <el-tab-pane label="班次管理" name="shifts">
            <div class="column-panel"><ShiftsPage /></div>
          </el-tab-pane>
        </el-tabs>
      </section>

      <section class="dashboard-column">
        <el-tabs v-model="rightColumnTab" type="border-card" class="column-tabs">
          <el-tab-pane label="补休管理" name="extraRest">
            <div class="column-panel"><ExtraRestPage @saved="refreshPeople" /></div>
          </el-tab-pane>
          <el-tab-pane label="配置管理" name="config">
            <div class="column-panel"><ConfigPage /></div>
          </el-tab-pane>
        </el-tabs>
      </section>
    </div>

    <div v-else class="dashboard-grid">
      <div class="dashboard-grid-cell"><PeoplePage ref="peoplePage" /></div>
      <div class="dashboard-grid-cell"><ShiftsPage /></div>
      <div class="dashboard-grid-cell"><ExtraRestPage @saved="refreshPeople" /></div>
      <div class="dashboard-grid-cell"><ConfigPage /></div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import PeoplePage from './People.vue'
import ShiftsPage from './Shifts.vue'
import ExtraRestPage from './ExtraRest.vue'
import ConfigPage from './ConfigManagement.vue'

type LayoutMode = 'single-column' | 'two-column-tabs' | 'four-grid'

const SINGLE_COLUMN_MAX_WIDTH = 1100
const FOUR_GRID_MIN_WIDTH = 1440
const FOUR_GRID_MIN_HEIGHT = 1001

const dashboardElement = ref<HTMLElement | null>(null)
const peoplePage = ref<InstanceType<typeof PeoplePage> | null>(null);
const refreshPeople = () => peoplePage.value?.loadPeople();
const layoutMode = ref<LayoutMode>('two-column-tabs')
const activeTab = ref('people')
const leftColumnTab = ref('people')
const rightColumnTab = ref('extraRest')
let dashboardResizeObserver: ResizeObserver | null = null

const updateLayoutMode = () => {
  const element = dashboardElement.value
  if (!element) return

  const { width, height } = element.getBoundingClientRect()
  if (width < SINGLE_COLUMN_MAX_WIDTH) {
    layoutMode.value = 'single-column'
  } else if (width >= FOUR_GRID_MIN_WIDTH && height >= FOUR_GRID_MIN_HEIGHT) {
    layoutMode.value = 'four-grid'
  } else {
    layoutMode.value = 'two-column-tabs'
  }
}

onMounted(() => {
  updateLayoutMode()
  if (dashboardElement.value) {
    dashboardResizeObserver = new ResizeObserver(updateLayoutMode)
    dashboardResizeObserver.observe(dashboardElement.value)
  }
})

onUnmounted(() => {
  dashboardResizeObserver?.disconnect()
})
</script>

<style lang="scss" scoped>
.dashboard-page {
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  overflow: hidden;
}

.dashboard-tabs-container,
.dashboard-column-layout,
.dashboard-column,
.dashboard-grid,
.dashboard-grid-cell {
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.dashboard-tabs-container,
.dashboard-column,
.dashboard-column-layout {
  display: flex;
}

.dashboard-column-layout {
  gap: 16px;
}

.dashboard-column {
  flex: 1;
  overflow: hidden;
}

.dashboard-tabs,
.column-tabs {
  width: 100%;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;

  :deep(.el-tabs__content) {
    flex: 1;
    min-height: 0;
    padding: 12px;
    overflow: hidden;
  }

  :deep(.el-tab-pane) {
    height: 100%;
    min-height: 0;
  }
}

.column-panel,
.tab-content-wrapper {
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.dashboard-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  grid-template-rows: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.dashboard-grid-cell {
  overflow: hidden;
}
</style>
