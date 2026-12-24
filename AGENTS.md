# 仓库指南

## 项目结构与模块组织

本仓库是一个基于 Vue 3 + TypeScript 的排班应用，桌面端使用 Vite/Electron 壳层。前端代码位于 `src/`：页面在 `src/pages/`，可复用逻辑在 `src/composables/`，业务操作在 `src/services/`，持久化适配器在 `src/repositories/`，共享类型在 `src/types/`，工具函数在 `src/utils/`。Electron 主进程、preload、日志与数据库集成代码位于 `electron/`。内置中国节假日数据在 `src/data/builtinHolidays/`；文档资源在 `docs/`。打包配置使用 `electron-builder.yml`，发布自动化在 `.github/workflows/release.yml`。

## 构建、测试与开发命令

使用 `npm ci` 安装锁定依赖（本地试验依赖时可用 `npm install`）。

- `npm run dev` — 启动 Vite 开发服务器。
- `npm run dev:electron` — 运行 Electron 开发模式。
- `npm run lint` / `npm run lint:fix` — 检查或自动修复 ESLint 问题。
- `npm run type-check` 与 `npm run type-check:electron` — 检查前端与 Electron 类型。
- `npm run build:desktop` — 类型检查并构建 `dist/` 与 `dist-electron/`。
- `npm run build:all` — 刷新节假日数据，并生成 portable、NSIS、ZIP 等 Windows 安装包。

项目没有独立的自动化测试套件；以 lint、两次类型检查以及相应构建作为基础验证手段。

## 编码风格与命名约定

遵循 `.eslintrc.cjs` 与现有的 Vue 3 Composition API 写法。TypeScript/JavaScript 使用两空格缩进、分号与单引号。Vue 组件与类名使用 PascalCase；函数与变量使用 camelCase。有意未使用的参数以 `_` 作为前缀。持久化与业务规则应放在 repositories/services 中，而不是页面组件里。

## 测试指南

在 Web 与 Electron 模式下手动验证受影响的流程，尤其是排班拖拽、导入/导出、节假日处理与本地数据迁移。提交前运行 `npm run lint`、两次 type-check 命令，以及 `npm run build:desktop`。若涉及打包变更，还需运行 `npm run pack:dir` 或相应的发布命令。

## 提交与 Pull Request 指南

近期提交使用带类别前缀的消息，如 `feat:`、`chore:`、`docs:`，描述常用中文（例如：`feat: 增加排班页滚动诊断日志`）。提交应保持聚焦并遵循该约定。Pull Request 应说明用户可见变更与数据模型变更，列出验证命令，在适用时关联 issue，UI 变更请附截图或录屏。不要提交 `dist/`、`dist-electron/`、`release/`、日志或本地环境文件。

## 安全与配置提示

这是一个本地优先（local-first）应用。切勿提交密钥或 `.env` 文件。将 repository 与数据库/schema 变更视为迁移敏感操作；在修改初始化或持久化逻辑时，务必验证备份与导入行为。
