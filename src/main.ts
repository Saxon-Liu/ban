import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import App from './App.vue'
import { initializeSystem } from '@/services'

import SchedulePage from './pages/Schedule.vue'
import DashboardPage from './pages/Dashboard.vue'
import LoginPage from './pages/Login.vue'
import { applyTheme, getStoredThemeMode, isAuthSessionValid, refreshAuthSessionExpiry } from './utils'

const routes = [
  { path: '/', redirect: '/schedule' },
  { path: '/login', component: LoginPage, name: '登录', meta: { public: true } },
  { path: '/schedule', component: SchedulePage, name: '排班管理' },
  { path: '/dashboard', component: DashboardPage, name: '基础配置' },
]

const router = createRouter({
  history: createWebHashHistory(),
  routes
})

router.beforeEach(async (to, _from, next) => {
  if (to.meta.public) {
    next()
    return
  }
  if (!(await isAuthSessionValid())) {
    next({ path: '/login', query: { redirect: to.fullPath } })
  } else {
    await refreshAuthSessionExpiry()
    next()
  }
})

if (!window.electronAPI?.isElectron) {
  document.getElementById('app')!.innerHTML = `
    <div style="height:100vh;display:flex;align-items:center;justify-content:center;font-family:Arial, sans-serif;color:#303133;background:#f5f7fa;">
      <div style="padding:24px 28px;border:1px solid #dcdfe6;border-radius:8px;background:#fff;">
        请在桌面端运行排班系统
      </div>
    </div>
  `
} else {
  // 创建应用
  const app = createApp(App)

  applyTheme(getStoredThemeMode())

  app.use(ElementPlus, {
    locale: zhCn
  })
  app.use(router)

  // 初始化系统数据
  initializeSystem().catch(error => {
    console.error('系统初始化失败:', error)
  })

  app.mount('#app')
}
