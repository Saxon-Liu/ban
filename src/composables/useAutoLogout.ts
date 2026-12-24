import { onBeforeUnmount, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  AUTO_LOGOUT_ENABLED_KEY,
  AUTO_LOGOUT_TOTAL_KEY,
  AUTO_LOGOUT_TOTAL_MINUTES,
  AUTO_LOGOUT_WARNING_KEY,
  AUTO_LOGOUT_WARNING_MINUTES,
  clearAuthSession,
  isAuthSessionValid,
  refreshAuthSessionExpiry,
} from '@/utils'

const ACTIVITY_EVENTS: Array<keyof DocumentEventMap> = [
  'mousedown',
  'keydown',
  'scroll',
  'touchstart',
]
const ACTIVITY_REFRESH_THROTTLE_MS = 5000

function getAutoLogoutConfig() {
  const enabledRaw = localStorage.getItem(AUTO_LOGOUT_ENABLED_KEY)
  const warningRaw = Number(localStorage.getItem(AUTO_LOGOUT_WARNING_KEY))
  const totalRaw = Number(localStorage.getItem(AUTO_LOGOUT_TOTAL_KEY))

  const enabled = enabledRaw === null ? true : enabledRaw === 'true'
  const warningMinutes = Number.isFinite(warningRaw) && warningRaw >= 1 ? warningRaw : AUTO_LOGOUT_WARNING_MINUTES
  const totalMinutes =
    Number.isFinite(totalRaw) && totalRaw > warningMinutes ? totalRaw : AUTO_LOGOUT_TOTAL_MINUTES

  return {
    enabled,
    warningMinutes,
    totalMinutes: totalMinutes > warningMinutes ? totalMinutes : warningMinutes + 1,
  }
}

export function useAutoLogout() {
  const route = useRoute()
  const router = useRouter()

  let warningTimer: ReturnType<typeof setTimeout> | null = null
  let forceLogoutTimer: ReturnType<typeof setTimeout> | null = null
  let warningVisible = false
  let closingForActivity = false
  let lastActivityRefreshAt = 0
  let activityRefreshInFlight = false
  // 用递增 token 区分已失效的弹窗回调，避免退出登录后旧弹窗继续触发状态变更。
  let warningToken = 0

  const isPublicRoute = () => route.path === '/login' || route.matched.some(record => record.meta.public)

  const isAutoLogoutActive = async () => !isPublicRoute() && await isAuthSessionValid()

  const clearTimers = () => {
    if (warningTimer) {
      clearTimeout(warningTimer)
      warningTimer = null
    }
    if (forceLogoutTimer) {
      clearTimeout(forceLogoutTimer)
      forceLogoutTimer = null
    }
  }

  const scheduleWarningTimer = () => {
    clearTimers()
    const config = getAutoLogoutConfig()
    if (!config.enabled) return

    warningTimer = setTimeout(() => {
      void showWarning()
    }, config.warningMinutes * 60 * 1000)
  }

  const closeWarning = () => {
    if (!warningVisible) return
    closingForActivity = true
    warningVisible = false
    warningToken += 1
    ElMessageBox.close()
    setTimeout(() => {
      closingForActivity = false
    }, 100)
  }

  const logout = async (message?: string) => {
    clearTimers()
    closeWarning()
    await clearAuthSession()
    if (message) {
      ElMessage.warning(message)
    }
    if (!isPublicRoute()) {
      await router.push('/login')
    }
  }

  const resetTimers = async () => {
    clearTimers()
    if (!(await isAutoLogoutActive())) return
    scheduleWarningTimer()
  }

  const handleWarningClosed = () => {
    // 程序主动关闭弹窗只表示用户继续使用，不应进入取消登录分支。
    if (closingForActivity) {
      closingForActivity = false
      return
    }

    warningVisible = false
    void (async () => {
      if (await refreshAuthSessionExpiry()) {
        scheduleWarningTimer()
      }
    })()
  }

  const showWarning = async () => {
    if (warningVisible || !(await isAutoLogoutActive())) return
    const config = getAutoLogoutConfig()
    if (!config.enabled) return

    const currentToken = ++warningToken
    warningVisible = true
    forceLogoutTimer = setTimeout(() => {
      void (async () => {
        // 如果弹窗已被活动、路由跳转或手动退出关闭，则忽略旧定时器。
        if (currentToken !== warningToken) {
          return
        }
        if (!(await isAutoLogoutActive())) {
          warningVisible = false
          clearTimers()
          return
        }
        void logout('长时间未操作，已自动退出登录')
      })()
    }, (config.totalMinutes - config.warningMinutes) * 60 * 1000)

    try {
      await ElMessageBox.confirm(
        `您已连续 ${config.warningMinutes} 分钟未操作，再过 ${
          config.totalMinutes - config.warningMinutes
        } 分钟将自动退出登录。`,
        '会话超时提醒',
        {
          confirmButtonText: '继续使用',
          cancelButtonText: '退出登录',
          closeOnClickModal: false,
          closeOnPressEscape: false,
          distinguishCancelAndClose: true,
          type: 'warning',
        }
      )

      if (currentToken !== warningToken) {
        return
      }
      warningVisible = false
      if (await refreshAuthSessionExpiry()) {
        scheduleWarningTimer()
      }
    } catch (action) {
      if (currentToken !== warningToken) {
        return
      }
      if (action === 'cancel') {
        void logout()
        return
      }
      handleWarningClosed()
    }
  }

  const handleActivity = () => {
    if (isPublicRoute() || warningVisible || activityRefreshInFlight) return
    const now = Date.now()
    if (now - lastActivityRefreshAt < ACTIVITY_REFRESH_THROTTLE_MS) return

    lastActivityRefreshAt = now
    activityRefreshInFlight = true
    void (async () => {
      try {
        if (await refreshAuthSessionExpiry()) {
          scheduleWarningTimer()
        } else {
          clearTimers()
        }
      } finally {
        activityRefreshInFlight = false
      }
    })()
  }

  onMounted(() => {
    ACTIVITY_EVENTS.forEach((eventName) => {
      document.addEventListener(eventName, handleActivity, { passive: true })
    })
  })

  onBeforeUnmount(() => {
    clearTimers()
    closeWarning()
    ACTIVITY_EVENTS.forEach((eventName) => {
      document.removeEventListener(eventName, handleActivity)
    })
  })

  watch(
    () => route.path,
    () => {
      if (isPublicRoute()) {
        clearTimers()
        closeWarning()
        return
      }
      void (async () => {
        if (await refreshAuthSessionExpiry()) {
          lastActivityRefreshAt = Date.now()
          scheduleWarningTimer()
        } else {
          clearTimers()
        }
      })()
    },
    { immediate: true }
  )

  return {
    resetAutoLogoutTimer: resetTimers,
    triggerLogout: () => logout(),
  }
}
