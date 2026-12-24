/**
 * 工具模块导出
 * 统一导出所有工具函数和常量
 */

// 通用工具函数
export {
  generateId,
  getIdDisplaySuffix,
  getCurrentDateTime,
  formatDate,
  sortByOrder,
  deepClone,
  debounce,
  throttle,
  getAdaptiveTextColor,
} from './common'

export {
  clearAuthSession,
  createInitialPassword,
  getAuthState,
  invalidateAuthSessions,
  isAuthSessionValid,
  loginWithSecret,
  refreshAuthSessionExpiry,
} from './auth'
export type { AuthState } from './auth'

export {
  clearCustomSecret,
  setCustomSecret,
  verifyLoginSecret,
  verifyResetCode,
} from './credentials'

export {
  consumeReloadSuccessNotice,
  setReloadSuccessNotice,
} from './reloadNotice'

export {
  saveBlobFile,
  saveTextFile,
} from './fileSave'

export {
  applyTheme,
  getStoredThemeMode,
  isSystemDark,
  THEME_KEY,
} from './theme'

// 日期工具函数
export { 
  getMonthDates, 
  getWeekdayName, 
  isWeekend, 
  getCurrentMonth, 
  getPreviousMonth, 
  getNextMonth, 
  getDaysInMonth, 
  formatMonthDisplay, 
  parseDate 
} from './date'

// 常量
export {
  DEFAULT_COLORS,
  DEFAULT_SHIFTS,
  DB_TABLES,
  ROUTE_PATHS,
  DATE_FORMATS,
  DRAG_TYPES,
  WEEKDAY_NAMES,
  AUTH_EXPIRY_HOURS,
  AUTO_LOGOUT_WARNING_MINUTES,
  AUTO_LOGOUT_TOTAL_MINUTES,
  AUTO_LOGOUT_ENABLED_KEY,
  AUTO_LOGOUT_WARNING_KEY,
  AUTO_LOGOUT_TOTAL_KEY,
} from './constants'
