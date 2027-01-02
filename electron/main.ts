import { performance } from 'node:perf_hooks'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import electron from 'electron'
import type { WebContents } from 'electron'
import { HOLIDAY_REMOTE_CONNECT_SOURCES } from '../shared/holidayRemote'
import { appLogger, errorLogger } from './logger'
import { SQLiteAppService } from './sqliteApp'

const { app, BrowserWindow, crashReporter, dialog, ipcMain, Menu, session, shell } = electron

const APP_NAME = '班'
const APP_ID = 'com.paiban.electron'
const MAX_RENDERER_LOG_FIELD_LENGTH = 4000
const MAX_CRASH_DUMP_FILES = 20
const MAX_LOG_EXPORT_BYTES = 20 * 1024 * 1024
const LOG_EXPORT_TRUNCATION_NOTICE = '\n\n===== export-notice =====\n日志导出已达到 20 MB 上限，较早的内容或诊断信息可能未包含。\n'
const MAX_LOG_EXPORT_CONTENT_BYTES =
  MAX_LOG_EXPORT_BYTES - Buffer.byteLength(LOG_EXPORT_TRUNCATION_NOTICE, 'utf8')

let crashReporterStarted = false
let crashReporterStartError: string | null = null

if (app.getName() !== APP_NAME) {
  app.setName(APP_NAME)
}
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID)
}

function getErrorSummary(error: unknown) {
  return error instanceof Error
    ? { message: error.message, stack: error.stack, name: error.name }
    : { message: String(error) }
}

function getCrashDumpsPath() {
  try {
    return app.getPath('crashDumps')
  } catch {
    return null
  }
}

function getCrashReporterDiagnostics() {
  let uploadToServer: boolean | undefined
  let parameters: Record<string, string> | undefined
  let lastUploadedReport: Electron.CrashReport | null | undefined

  if (crashReporterStarted) {
    try {
      uploadToServer = crashReporter.getUploadToServer()
      parameters = crashReporter.getParameters()
      lastUploadedReport = crashReporter.getLastCrashReport()
    } catch (error) {
      crashReporterStartError = crashReporterStartError || getErrorSummary(error).message
    }
  }

  return {
    started: crashReporterStarted,
    startError: crashReporterStartError,
    uploadToServer,
    dumpsPath: getCrashDumpsPath(),
    parameters,
    lastUploadedReport,
  }
}

function initializeCrashReporter() {
  try {
    crashReporter.start({
      productName: APP_NAME,
      uploadToServer: false,
      ignoreSystemCrashHandler: false,
      compress: true,
      globalExtra: {
        appName: APP_NAME,
        appVersion: app.getVersion(),
        electron: process.versions.electron || '',
        platform: process.platform,
      },
    })
    crashReporterStarted = true
  } catch (error) {
    crashReporterStartError = getErrorSummary(error).message
  }
}

initializeCrashReporter()

class AppManager {
  private mainWindow: InstanceType<typeof BrowserWindow> | null = null
  private appService: SQLiteAppService | null = null
  private securityInitialized = false
  private readonly appContext = {
    userName: '本地用户',
    roles: ['user'],
    permissions: ['read', 'write'],
    routeBase: '',
    defaultRoute: '/#/',
    themeMode: 'system',
    locale: 'zh-CN',
  }

  private getRendererEntry() {
    const devServerUrl = process.env.VITE_DEV_SERVER_URL
    if (devServerUrl) return { type: 'url' as const, value: devServerUrl }
    return {
      type: 'file' as const,
      value: path.resolve(__dirname, '../dist/index.html'),
    }
  }

  private getDevOrigins() {
    const devServerUrl = process.env.VITE_DEV_SERVER_URL
    if (!devServerUrl) {
      return []
    }

    try {
      const url = new URL(devServerUrl)
      return [url.origin, `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`]
    } catch {
      return []
    }
  }

  private isDevelopment() {
    return !app.isPackaged || Boolean(process.env.VITE_DEV_SERVER_URL)
  }

  private shouldOpenDevTools() {
    if (!this.isDevelopment()) {
      return false
    }
    return process.env.ELECTRON_OPEN_DEVTOOLS !== '0'
  }

  private buildContentSecurityPolicy() {
    const allowedOrigins = [...this.getDevOrigins()]
    const scriptSources = ["'self'"]
    const connectSources = [
      "'self'",
      ...allowedOrigins,
      ...HOLIDAY_REMOTE_CONNECT_SOURCES,
    ]

    if (this.isDevelopment()) {
      scriptSources.push("'unsafe-eval'")
      connectSources.push('http://127.0.0.1:2510', 'http://localhost:2510', 'ws://127.0.0.1:2510', 'ws://localhost:2510')
    }

    return [
      `default-src 'self'`,
      `script-src ${scriptSources.join(' ')}`,
      `style-src 'self' 'unsafe-inline'`,
      `img-src 'self' data: blob:`,
      `font-src 'self' data:`,
      `connect-src ${connectSources.join(' ')}`,
      `worker-src 'self' blob:`,
      `media-src 'self' data: blob:`,
      `object-src 'none'`,
      `base-uri 'self'`,
      `frame-ancestors 'none'`,
    ].join('; ')
  }

  private getIconPath() {
    const candidates = [
      path.resolve(__dirname, '../resources/icon.ico'),
      path.resolve(__dirname, '../resources/icon.png'),
      path.resolve(__dirname, '../resources/icon.svg'),
    ]
    return candidates.find((candidate) => fs.existsSync(candidate))
  }

  private getPreloadPath() {
    const candidates = [
      path.resolve(__dirname, './preload.js'),
      path.resolve(__dirname, './preload.mjs'),
    ]
    const resolvedPath = candidates.find((candidate) => fs.existsSync(candidate))
    if (!resolvedPath) {
      throw new Error('未找到预加载脚本产物')
    }
    return resolvedPath
  }

  private collectDiagnostics(reason = 'unknown') {
    return {
      reason,
      timestamp: new Date().toISOString(),
      pid: process.pid,
      uptime: process.uptime(),
      isPackaged: app.isPackaged,
      versions: process.versions,
      memoryUsage: process.memoryUsage(),
      cpuUsage: process.cpuUsage(),
      resourceUsage:
        typeof process.resourceUsage === 'function' ? process.resourceUsage() : undefined,
      systemMemory:
        typeof process.getSystemMemoryInfo === 'function' ? process.getSystemMemoryInfo() : undefined,
      os: {
        platform: os.platform(),
        release: os.release(),
        totalmem: os.totalmem(),
        freemem: os.freemem(),
        loadavg: os.loadavg(),
      },
      appMetrics:
        app.isReady() && typeof app.getAppMetrics === 'function'
          ? app.getAppMetrics().map((metric) => ({
              pid: metric.pid,
              type: metric.type,
              cpuPercent: metric.cpu?.percentCPUUsage,
              workingSetSize: metric.memory?.workingSetSize,
              privateBytes: metric.memory?.privateBytes,
              sandboxed: metric.sandboxed,
            }))
          : [],
      crashReporter: getCrashReporterDiagnostics(),
    }
  }

  private logDiagnostics(level: 'info' | 'warn' | 'error', message: string, reason: string, extra = {}) {
    const logger = level === 'error' ? errorLogger : appLogger
    logger[level](message, {
      reason,
      diagnostics: this.collectDiagnostics(reason),
      ...extra,
    })
  }

  private getWebContentsState(webContents: WebContents) {
    try {
      return {
        id: webContents.id,
        url: webContents.getURL(),
        isDestroyed: webContents.isDestroyed(),
        isLoading: webContents.isLoading(),
        isLoadingMainFrame: webContents.isLoadingMainFrame(),
        isWaitingForResponse: webContents.isWaitingForResponse(),
      }
    } catch (error) {
      return {
        error: getErrorSummary(error),
      }
    }
  }

  private setupWebContentsDiagnostics(targetWindow: InstanceType<typeof BrowserWindow>) {
    const { webContents } = targetWindow

    targetWindow.on('unresponsive', () => {
      this.logDiagnostics('error', '主窗口无响应', 'browser-window-unresponsive', {
        webContents: this.getWebContentsState(webContents),
      })
    })

    targetWindow.on('responsive', () => {
      this.logDiagnostics('info', '主窗口恢复响应', 'browser-window-responsive', {
        webContents: this.getWebContentsState(webContents),
      })
    })

    webContents.on('render-process-gone', (_event, details) => {
      this.logDiagnostics('error', '渲染进程终止', 'render-process-gone', {
        details,
        webContents: this.getWebContentsState(webContents),
      })
    })

    webContents.on('unresponsive', () => {
      this.logDiagnostics('error', '渲染进程无响应', 'webcontents-unresponsive', {
        webContents: this.getWebContentsState(webContents),
      })
    })

    webContents.on('responsive', () => {
      this.logDiagnostics('info', '渲染进程恢复响应', 'webcontents-responsive', {
        webContents: this.getWebContentsState(webContents),
      })
    })

    webContents.on('preload-error', (_event, preloadPath, error) => {
      this.logDiagnostics('error', '预加载脚本异常', 'preload-error', {
        preloadPath,
        error: getErrorSummary(error),
        webContents: this.getWebContentsState(webContents),
      })
    })

    webContents.on(
      'did-fail-load',
      (
        _event,
        errorCode,
        errorDescription,
        validatedURL,
        isMainFrame,
        frameProcessId,
        frameRoutingId
      ) => {
        this.logDiagnostics('error', '页面加载失败', 'did-fail-load', {
          errorCode,
          errorDescription,
          validatedURL,
          isMainFrame,
          frameProcessId,
          frameRoutingId,
          webContents: this.getWebContentsState(webContents),
        })
      }
    )

    webContents.on(
      'did-fail-provisional-load',
      (
        _event,
        errorCode,
        errorDescription,
        validatedURL,
        isMainFrame,
        frameProcessId,
        frameRoutingId
      ) => {
        this.logDiagnostics('error', '页面预加载失败', 'did-fail-provisional-load', {
          errorCode,
          errorDescription,
          validatedURL,
          isMainFrame,
          frameProcessId,
          frameRoutingId,
          webContents: this.getWebContentsState(webContents),
        })
      }
    )
  }

  private truncateRendererLogField(value: unknown, fallback = '') {
    if (typeof value !== 'string') return fallback
    return value.length > MAX_RENDERER_LOG_FIELD_LENGTH
      ? `${value.slice(0, MAX_RENDERER_LOG_FIELD_LENGTH)}...[truncated ${value.length - MAX_RENDERER_LOG_FIELD_LENGTH}]`
      : value
  }

  private normalizeRendererLogPayload(payload: unknown) {
    const source = payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {}
    const level = source.level === 'info' || source.level === 'warn' ? source.level : 'error'

    return {
      level,
      source: this.truncateRendererLogField(source.source, 'renderer'),
      message: this.truncateRendererLogField(source.message, '渲染进程日志'),
      data: source.data ?? null,
      url: this.truncateRendererLogField(source.url),
      userAgent: this.truncateRendererLogField(source.userAgent),
      time: this.truncateRendererLogField(source.time, new Date().toISOString()),
    }
  }

  private async createWindow() {
    const windowStart = performance.now()
    const icon = this.getIconPath()
    this.mainWindow = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: 1100,
      minHeight: 600,
      title: '排班系统',
      icon,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        preload: this.getPreloadPath(),
      },
    })

    this.mainWindow.once('ready-to-show', () => {
      this.mainWindow?.show()
    })

    this.setupWebContentsDiagnostics(this.mainWindow)

    this.mainWindow.on('closed', () => {
      this.mainWindow = null
    })

    const rendererEntry = this.getRendererEntry()
    const loadStart = performance.now()
    if (rendererEntry.type === 'url') {
      await this.mainWindow.loadURL(rendererEntry.value)
    } else {
      await this.mainWindow.loadFile(rendererEntry.value)
    }
    const rendererMs = Math.round(performance.now() - loadStart)
    if (rendererEntry.type === 'url' && this.shouldOpenDevTools()) {
      this.mainWindow.webContents.openDevTools()
    }
    return { windowMs: Math.round(loadStart - windowStart), rendererMs }
  }

  private getActiveMainWindow() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      throw new Error('主窗口不可用')
    }
    return this.mainWindow
  }

  private async collectCrashDumpFiles() {
    const root = getCrashDumpsPath()
    if (!root) {
      return { root, files: [], total: 0, truncated: false }
    }

    const files: Array<{
      relativePath: string
      size: number
      mtime: string
    }> = []
    const pendingDirs = [{ relativePath: '', depth: 0 }]

    try {
      while (pendingDirs.length > 0) {
        const current = pendingDirs.pop()!
        const currentPath = path.join(root, current.relativePath)
        const entries = await fsp.readdir(currentPath, { withFileTypes: true })

        for (const entry of entries) {
          const relativePath = path.join(current.relativePath, entry.name)
          const entryPath = path.join(root, relativePath)

          if (entry.isDirectory()) {
            if (current.depth < 3) {
              pendingDirs.push({ relativePath, depth: current.depth + 1 })
            }
            continue
          }

          if (!entry.isFile()) continue
          const lowerName = entry.name.toLowerCase()
          if (
            !lowerName.endsWith('.dmp') &&
            !lowerName.endsWith('.dump') &&
            !lowerName.endsWith('.json') &&
            !lowerName.endsWith('.txt')
          ) {
            continue
          }

          const stat = await fsp.stat(entryPath)
          files.push({
            relativePath,
            size: stat.size,
            mtime: stat.mtime.toISOString(),
          })
        }
      }
    } catch (error) {
      return {
        root,
        files,
        total: files.length,
        truncated: false,
        error: getErrorSummary(error),
      }
    }

    files.sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime))
    return {
      root,
      files: files.slice(0, MAX_CRASH_DUMP_FILES),
      total: files.length,
      truncated: files.length > MAX_CRASH_DUMP_FILES,
    }
  }

  private setupIPC() {
    const getAppService = () => {
      if (!this.appService) {
        throw new Error('应用数据服务尚未初始化')
      }
      return this.appService
    }

    ipcMain.handle('getAppContext', async () => this.appContext)
    ipcMain.handle('getVersion', async () => app.getVersion())
    ipcMain.handle('openExternal', async (_event, url: string) => {
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('仅允许打开 http/https 链接')
      }
      await shell.openExternal(url)
      return { success: true }
    })
    ipcMain.handle('appInvoke', async (_event, action: string, ...args: unknown[]) => {
      try {
        return await getAppService().invoke(action, args)
      } catch (error) {
        if (action === 'schedule.undo' || action === 'schedule.redo') {
          errorLogger.error(action === 'schedule.undo' ? '撤销排班失败' : '重做排班失败', {
            message: error instanceof Error ? error.message : '未知错误',
          });
        }
        throw error
      }
    })
    ipcMain.handle('logRenderer', async (_event, payload) => {
      const normalizedPayload = this.normalizeRendererLogPayload(payload)
      const { level } = normalizedPayload
      if (level === 'info') {
        appLogger.info('渲染进程日志', normalizedPayload)
      } else if (level === 'warn') {
        appLogger.warn('渲染进程日志', normalizedPayload)
      } else {
        errorLogger.error('渲染进程日志', normalizedPayload)
      }
      return { success: true }
    })
    ipcMain.handle('exportLog', async () => {
      const logDir = path.join(app.getPath('userData'), 'logs')
      if (!fs.existsSync(logDir)) {
        return { success: false, reason: 'no-logs' as const }
      }

      await Promise.all([appLogger.flush(), errorLogger.flush()])

      const files = await fsp.readdir(logDir)
      const logFiles = await Promise.all(
        files
          .filter((file) => file.endsWith('.log'))
          .map(async (file) => {
            const filePath = path.join(logDir, file)
            const stat = await fsp.stat(filePath)
            return { name: file, path: filePath, mtime: stat.mtimeMs }
          })
      )

      logFiles.sort((a, b) => b.mtime - a.mtime)
      if (logFiles.length === 0) {
        return { success: false, reason: 'no-logs' as const }
      }

      const result = await dialog.showSaveDialog(this.getActiveMainWindow(), {
        title: '导出日志',
        defaultPath: `排班系统日志_${new Date().toISOString().slice(0, 10)}.log`,
        filters: [
          { name: '日志文件', extensions: ['log'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      })

      if (result.canceled || !result.filePath) {
        return { success: false, reason: 'canceled' as const }
      }

      const writeStream = fs.createWriteStream(result.filePath, { encoding: 'utf8' })
      writeStream.write('\uFEFF')
      let exportedBytes = Buffer.byteLength('\uFEFF', 'utf8')
      let truncated = false

      const writeChunk = (content: string) => {
        if (truncated) return
        const remaining = MAX_LOG_EXPORT_CONTENT_BYTES - exportedBytes
        if (remaining <= 0) {
          truncated = true
          return
        }

        const bytes = Buffer.from(content, 'utf8')
        if (bytes.length <= remaining) {
          writeStream.write(content)
          exportedBytes += bytes.length
          return
        }

        writeStream.write(bytes.subarray(0, remaining).toString('utf8'))
        exportedBytes = MAX_LOG_EXPORT_CONTENT_BYTES
        truncated = true
      }

      for (const file of logFiles) {
        writeChunk(`===== ${file.name} =====\n`)
        writeChunk(await fsp.readFile(file.path, 'utf8'))
        writeChunk('\n\n')
      }

      if (!truncated) {
        writeChunk('===== app-diagnostics.json =====\n')
        writeChunk(
          JSON.stringify(
            {
              appName: APP_NAME,
              appVersion: app.getVersion(),
              electronVersion: process.versions.electron || '',
              chromeVersion: process.versions.chrome || '',
              nodeVersion: process.versions.node || '',
              platform: process.platform,
              osRelease: os.release(),
              arch: process.arch,
              isPackaged: app.isPackaged,
              runtimeMode: app.isPackaged ? 'packaged' : 'development',
              userDataPath: app.getPath('userData'),
              databasePath: path.join(app.getPath('userData'), 'data', 'ban.sqlite'),
            },
            null,
            2
          )
        )
        writeChunk('\n\n===== crash-diagnostics.json =====\n')
        writeChunk(
          JSON.stringify(
            {
              crashReporter: getCrashReporterDiagnostics(),
              crashDumps: await this.collectCrashDumpFiles(),
            },
            null,
            2
          )
        )
        writeChunk('\n\n')
      }

      if (truncated) {
        writeStream.write(LOG_EXPORT_TRUNCATION_NOTICE)
      }

      await new Promise<void>((resolve, reject) => {
        writeStream.end(() => resolve())
        writeStream.on('error', reject)
      })

      appLogger.info('日志导出成功', {
        filePath: result.filePath,
        files: logFiles.map((file) => file.name),
      })
      return {
        success: true,
        filePath: result.filePath,
        files: logFiles.map((file) => file.name),
        truncated,
      }
    })
    ipcMain.handle(
      'saveTextFile',
      async (
        _event,
        defaultFileName: string,
        content: string,
        filters: Array<{ name: string; extensions: string[] }> = [
          { name: '文本文件', extensions: ['txt'] },
          { name: '所有文件', extensions: ['*'] },
        ]
      ) => {
        const result = await dialog.showSaveDialog(this.getActiveMainWindow(), {
          title: '保存文件',
          defaultPath: defaultFileName,
          filters,
        })

        if (result.canceled || !result.filePath) {
          return { success: false, canceled: true }
        }

        await fsp.writeFile(result.filePath, content, 'utf8')
        return {
          success: true,
          canceled: false,
          filePath: result.filePath,
        }
      }
    )
    ipcMain.handle(
      'saveBinaryFile',
      async (
        _event,
        defaultFileName: string,
        bytes: number[],
        filters: Array<{ name: string; extensions: string[] }> = [
          { name: '二进制文件', extensions: ['bin'] },
          { name: '所有文件', extensions: ['*'] },
        ]
      ) => {
        const result = await dialog.showSaveDialog(this.getActiveMainWindow(), {
          title: '保存文件',
          defaultPath: defaultFileName,
          filters,
        })

        if (result.canceled || !result.filePath) {
          return { success: false, canceled: true }
        }

        await fsp.writeFile(result.filePath, Buffer.from(bytes))
        return {
          success: true,
          canceled: false,
          filePath: result.filePath,
        }
      }
    )
  }

  private setupSecurity() {
    if (this.securityInitialized) {
      return
    }

    this.securityInitialized = true
    const webSession = session.defaultSession
    const filter = { urls: ['*://*/*'] }
    const allowedOrigins = new Set([
      'http://127.0.0.1:2510',
      'ws://127.0.0.1:2510',
      'http://localhost:2510',
      'ws://localhost:2510',
      ...HOLIDAY_REMOTE_CONNECT_SOURCES,
      ...this.getDevOrigins(),
    ])

    webSession.webRequest.onBeforeRequest(filter, (details, callback) => {
      const isAllowedOrigin = Array.from(allowedOrigins).some((origin) => details.url.startsWith(origin))
      if (!details.url.startsWith('file://') && !details.url.startsWith('devtools://') && !isAllowedOrigin) {
        if (this.isDevelopment()) {
          appLogger.warn('阻止外部请求', { url: details.url })
        }
        callback({ cancel: true })
        return
      }
      callback({})
    })

    webSession.webRequest.onHeadersReceived(filter, (details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            this.buildContentSecurityPolicy(),
          ],
        },
      })
    })
  }

  private setupEventHandlers() {
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') {
        app.quit()
      }
    })

    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        await this.createWindow()
      }
    })

    app.on('render-process-gone', (_event, webContents, details) => {
      this.logDiagnostics('error', '全局渲染进程终止', 'app-render-process-gone', {
        details,
        url: webContents.getURL(),
      })
    })

    app.on('child-process-gone', (_event, details) => {
      this.logDiagnostics('error', '子进程终止', 'child-process-gone', { details })
      if (details.type === 'GPU') {
        this.logDiagnostics('error', 'GPU 进程崩溃', 'gpu-process-gone', { details })
      }
    })
  }

  async initialize() {
    const start = performance.now()
    appLogger.info('应用初始化开始')
    await app.whenReady()
    appLogger.info('应用准备就绪', { ms: Math.round(performance.now() - start) })
    appLogger.info('崩溃采集初始化状态', getCrashReporterDiagnostics())

    const databaseStart = performance.now()
    this.appService = await SQLiteAppService.create(app.getPath('userData'))
    const databaseMs = Math.round(performance.now() - databaseStart)
    this.setupIPC()
    this.setupSecurity()
    this.setupEventHandlers()
    const { windowMs, rendererMs } = await this.createWindow()
    Menu.setApplicationMenu(null)
    this.mainWindow?.setMenuBarVisibility(false)
    appLogger.info('应用初始化完成', {
      ms: Math.round(performance.now() - start),
      databaseMs,
      windowMs,
      rendererMs,
    })
  }

  focusMainWindow() {
    if (!this.mainWindow) return
    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore()
    }
    this.mainWindow.focus()
  }
}

let appManager: AppManager | null = null
let fatalExitPending = false

async function flushLoggers(timeoutMs = 2000) {
  await Promise.allSettled([
    appLogger.flush(timeoutMs),
    errorLogger.flush(timeoutMs),
  ])
}

function exitAfterFatalLog(code: number) {
  if (fatalExitPending) return
  fatalExitPending = true
  process.exitCode = code
  void flushLoggers().finally(() => {
    process.exit(code)
  })
}

process.on('uncaughtException', (error) => {
  errorLogger.error('主进程未捕获异常', {
    ...getErrorSummary(error),
    crashReporter: getCrashReporterDiagnostics(),
  })
  exitAfterFatalLog(1)
})

process.on('unhandledRejection', (reason) => {
  errorLogger.error('主进程未处理的Promise拒绝', {
    reason:
      reason instanceof Error
        ? getErrorSummary(reason)
        : reason,
    crashReporter: getCrashReporterDiagnostics(),
  })
})

process.on('warning', (warning) => {
  appLogger.warn('主进程运行时警告', {
    warning: getErrorSummary(warning),
  })
})

process.on('message', (message) => {
  if (message !== 'electron-vite&type=hot-reload') {
    return
  }

  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.reload()
  }
})

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    appManager?.focusMainWindow()
  })

  appManager = new AppManager()
  void appManager.initialize().catch((error) => {
    errorLogger.error('应用启动失败', {
      ...getErrorSummary(error),
      crashReporter: getCrashReporterDiagnostics(),
    })
    exitAfterFatalLog(1)
  })
}
