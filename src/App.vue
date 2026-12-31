<template>
  <div id="app">
    <router-view v-if="isLoginPage" />
    <el-container v-else>
      <el-aside :width="asideCollapsed ? '0px' : asideWidth + 'px'" :class="['app-aside', { collapsed: asideCollapsed }]">
        <div class="aside-top">
          <el-button size="small" circle @click="toggleAside">
            <el-icon>
              <Fold />
            </el-icon>
          </el-button>
        </div>
        <transition name="fade">
          <el-menu
          :default-active="$route.path"
          router
          v-show="!asideCollapsed"
          >
          <el-menu-item index="/schedule">
            <el-icon>
              <Calendar />
            </el-icon>
            <span>排班管理</span>
          </el-menu-item>
          <el-menu-item index="/dashboard">
            <el-icon><Tools /></el-icon>
            <span>基础配置</span>
          </el-menu-item>
          </el-menu>
        </transition>
        <transition name="fade">
          <div class="aside-bottom" v-show="!asideCollapsed">
            <el-select v-model="themeMode" size="small" style="flex: 1">
              <el-option label="跟随系统" value="system" />
              <el-option label="亮色" value="light" />
              <el-option label="暗色" value="dark" />
            </el-select>
            <el-tooltip content="退出登录" placement="top">
              <el-button plain size="small" circle @click="handleLogout">
                <el-icon><SwitchButton /></el-icon>
              </el-button>
            </el-tooltip>
          </div>
        </transition>
        <div v-show="!asideCollapsed" class="aside-resizer" @mousedown="startAsideResize"></div>
      </el-aside>
      <el-main>
        <el-button v-if="asideCollapsed" class="aside-expand-btn" size="small" circle @click="toggleAside">
          <el-icon>
            <Expand />
          </el-icon>
        </el-button>
        <router-view />
      </el-main>
    </el-container>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage } from 'element-plus'
import { Calendar, Tools, Fold, Expand, SwitchButton } from '@element-plus/icons-vue'
import { useAutoLogout } from '@/composables/useAutoLogout'
import { settingsService } from '@/api'
import { applyTheme, consumeReloadSuccessNotice, getStoredThemeMode, THEME_KEY } from '@/utils'

const route = useRoute()

const isLoginPage = computed(() => route.path === '/login')
const { triggerLogout } = useAutoLogout()

const handleLogout = () => {
  void triggerLogout()
}

const themeMode = ref<'system' | 'light' | 'dark'>('system')
const ASIDE_WIDTH_KEY = 'aside-width'
const ASIDE_COLLAPSE_KEY = 'aside-collapsed'
const asideWidth = ref(130)
const asideCollapsed = ref(true)
let media: MediaQueryList | null = null
let mediaChangeHandler: (() => void) | null = null
let isAsideResizing = false
let stopAsideResizeListeners: (() => void) | null = null

const applyFontSize = (value: unknown) => {
  const size = value === 'small' || value === 'large' ? value : 'standard'
  document.documentElement.dataset.fontSize = size
}

const setResizeSelectionState = (resizing: boolean) => {
  isAsideResizing = resizing
  document.body.classList.toggle('aside-resizing', resizing)
}

const formatErrorDetails = (error: unknown) => ({
  time: new Date().toISOString(),
  message: error instanceof Error ? error.message : String(error),
  stack: error instanceof Error ? error.stack : undefined,
})

onMounted(async () => {
  const reloadNotice = consumeReloadSuccessNotice()
  if (reloadNotice) {
    ElMessage.success(reloadNotice)
  }
  try {
    themeMode.value = getStoredThemeMode()
    applyTheme(themeMode.value)
    const settings = await settingsService.getSettings()
    applyFontSize(settings.fontSize)
  } catch (error) {
    console.error('[app-settings-init-error]', formatErrorDetails(error))
  }
  try {
    const w = Number(localStorage.getItem(ASIDE_WIDTH_KEY) || '130')
    asideWidth.value = Number.isFinite(w) && w >= 130 && w <= 320 ? w : 130
    const c = localStorage.getItem(ASIDE_COLLAPSE_KEY)
    // 如果没有存储值，或者存储值不为 'false'，则默认为收起 (true)
    // 即：只有明确存为 'false' 时才展开
    asideCollapsed.value = c !== 'false'
  } catch (error) {
    console.error('[aside-init-error]', formatErrorDetails(error))
  }
  media = window.matchMedia('(prefers-color-scheme: dark)')
  mediaChangeHandler = () => themeMode.value === 'system' && applyTheme(themeMode.value)
  media.addEventListener('change', mediaChangeHandler)
})

onBeforeUnmount(() => {
  if (media && mediaChangeHandler) {
    media.removeEventListener('change', mediaChangeHandler)
  }
  stopAsideResizeListeners?.()
  if (isAsideResizing) {
    setResizeSelectionState(false)
  }
})

watch(themeMode, (val) => {
  localStorage.setItem(THEME_KEY, val)
  applyTheme(val)
})

const toggleAside = () => {
  asideCollapsed.value = !asideCollapsed.value
  try {
    localStorage.setItem(ASIDE_COLLAPSE_KEY, String(asideCollapsed.value))
  } catch (error) {
    console.error('[aside-toggle-error]', formatErrorDetails(error))
  }
}

const startAsideResize = (e: MouseEvent) => {
  if (asideCollapsed.value) return
  e.preventDefault()
  stopAsideResizeListeners?.()
  setResizeSelectionState(true)
  const startX = e.clientX
  const startWidth = asideWidth.value

  const onMove = (ev: MouseEvent) => {
    const delta = ev.clientX - startX
    asideWidth.value = Math.min(320, Math.max(130, startWidth + delta))
  }

  const cleanup = () => {
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    stopAsideResizeListeners = null
    setResizeSelectionState(false)
  }

  const onUp = () => {
    cleanup()
    try {
      localStorage.setItem(ASIDE_WIDTH_KEY, String(asideWidth.value))
    } catch (error) {
      console.error('[aside-resize-save-error]', formatErrorDetails(error))
    }
  }

  stopAsideResizeListeners = cleanup
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
}
</script>

<style>
#app {
  font-family: Avenir, Helvetica, Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  color: #2c3e50;
}

html,
body {
  margin: 0;
  padding: 0;
  height: 100%;
}

body.aside-resizing {
  user-select: none;
  cursor: col-resize;
}

html[data-font-size="small"] {
  --app-font-size: 13px;
}

html[data-font-size="standard"] {
  --app-font-size: 14px;
}

html[data-font-size="large"] {
  --app-font-size: 16px;
}

html[data-font-size] {
  --el-font-size-base: var(--app-font-size);
  --el-font-size-small: calc(var(--app-font-size) - 1px);
}

body,
#app {
  font-size: var(--app-font-size, 14px);
}

.el-container {
  height: 100vh;
}

.app-aside {
  position: relative;
  overflow: hidden;
  transition: width 0.25s ease;
  border-right: 1px solid var(--el-border-color-light);
  background:
    linear-gradient(
      180deg,
      var(--el-bg-color) 0%,
      var(--el-fill-color-blank) 100%
    );
}

.el-main {
  background-color: var(--el-bg-color-page);
  padding: 16px;
}

.aside-bottom {
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 8px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.aside-top {
  display: flex;
  align-items: center;
  padding: 8px 8px 6px;
}

.aside-resizer {
  position: absolute;
  top: 0;
  right: 0;
  width: 4px;
  height: 100%;
  cursor: col-resize;
}

.aside-expand-btn {
  position: fixed;
  left: 8px;
  top: 8px;
  z-index: 1000;
}

.app-aside.collapsed {
  pointer-events: none;
}

.fade-enter-active, .fade-leave-active {
  transition: opacity 0.2s ease;
}
.fade-enter-from, .fade-leave-to {
  opacity: 0;
}

.app-aside :deep(.el-menu) {
  border-right: 0;
  background: transparent;
}

.app-aside :deep(.el-menu-item) {
  margin: 4px 8px;
  height: 42px;
  line-height: 42px;
  border-radius: 10px;
}

.app-aside :deep(.el-menu-item.is-active) {
  background: var(--el-color-primary-light-9);
}

.app-aside :deep(.el-select .el-input__wrapper) {
  box-shadow: 0 0 0 1px var(--el-border-color-light) inset;
}
</style>
