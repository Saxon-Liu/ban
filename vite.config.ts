import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { resolve } from "path";
import { spawnSync } from "child_process";
import electron from "vite-plugin-electron/simple";
import { HOLIDAY_REMOTE_CONNECT_SOURCES } from "./shared/holidayRemote";
import {
  hashAuthSecret,
  loadAuthConfig,
  validateAuthConfig,
} from "./scripts/auth-config-loader";

type ElectronStartup = ((argv?: string[], options?: Record<string, unknown>) => Promise<void>) & {
  exit?: () => Promise<void>;
  __codexExitPatched?: boolean;
};

function patchElectronStartupExit(startup: ElectronStartup) {
  if (process.platform !== "win32" || startup.__codexExitPatched) {
    return;
  }

  startup.exit = async () => {
    const electronApp = process.electronApp;
    if (!electronApp?.pid) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      electronApp.removeAllListeners();
      electronApp.once("exit", finish);

      const result = spawnSync("taskkill", ["/pid", String(electronApp.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });

      if (result.error || result.status !== 0) {
        finish();
        return;
      }

      setTimeout(finish, 2000);
    });
  };

  startup.__codexExitPatched = true;
}

function buildRendererCsp(mode: string, options: { includeFrameAncestors?: boolean } = {}) {
  const { includeFrameAncestors = true } = options;
  const isDevelopment = mode === "development" || mode === "electron";
  const scriptSources = ["'self'"];
  const connectSources = ["'self'", ...HOLIDAY_REMOTE_CONNECT_SOURCES];

  if (isDevelopment) {
    scriptSources.push("'unsafe-eval'");
    connectSources.push(
      "http://127.0.0.1:2510",
      "http://localhost:2510",
      "ws://127.0.0.1:2510",
      "ws://localhost:2510"
    );
  }

  const directives = [
    `default-src 'self'`,
    `script-src ${scriptSources.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connectSources.join(" ")}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
  ];

  if (includeFrameAncestors) {
    directives.push("frame-ancestors 'none'");
  }

  return directives.join("; ");
}

// https://vitejs.dev/config/
export default defineConfig(async ({ command, mode }) => {
  const isElectronMode = mode === "electron";
  let defaultPasswordHash = "";
  let resetCodeHash = "";

  if (isElectronMode) {
    const authConfig = loadAuthConfig(__dirname);
    const authValidation = validateAuthConfig(authConfig);

    if (command === "build" && !authValidation.valid) {
      throw new Error(
        `[auth-config] 打包前安全配置未就绪：\n${authValidation.errors
          .map((err) => `  - ${err}`)
          .join("\n")}\n请先运行 \`npm run menu -- check:auth-config\` 引导生成 .env.local，或在环境变量中配置 APP_DEFAULT_PASSWORD 和 APP_RESET_CODE。`
      );
    }

    defaultPasswordHash = hashAuthSecret(authConfig.defaultPassword);
    resetCodeHash = hashAuthSecret(authConfig.resetCode);

    if (command !== "build" && !authValidation.valid) {
      console.warn(
        "[auth-config] 未检测到完整的 .env.local 配置，开发模式将不内置默认密码（首次启动可在登录页创建密码）。"
      );
    }
  }

  const electronPlugins = isElectronMode
    ? await electron({
      main: {
        entry: "electron/main.ts",
        async onstart({ startup }) {
          patchElectronStartupExit(startup as ElectronStartup);
          delete process.env.ELECTRON_RUN_AS_NODE;
          await startup(["."], {
            stdio: ["inherit", "pipe", "pipe", "ipc"],
          });

          const electronApp = process.electronApp;
          if (electronApp?.stdout) {
            electronApp.stdout.setEncoding("utf8");
            electronApp.stdout.on("data", (chunk: string) => {
              process.stdout.write(chunk);
            });
          }
          if (electronApp?.stderr) {
            electronApp.stderr.setEncoding("utf8");
            electronApp.stderr.on("data", (chunk: string) => {
              process.stderr.write(chunk);
            });
          }
        },
        vite: {
          define: {
            __APP_DEFAULT_PASSWORD_HASH__: JSON.stringify(defaultPasswordHash),
            __APP_RESET_CODE_HASH__: JSON.stringify(resetCodeHash),
          },
          build: {
            outDir: "dist-electron",
            emptyOutDir: true,
            rollupOptions: {
              external: ["sql.js"],
            },
          },
        },
      },
        preload: {
          input: "electron/preload.ts",
          vite: {
            build: {
              outDir: "dist-electron",
            },
          },
        },
      })
    : [];

  return {
    base: "./",
    appType: "spa",
    plugins: [
      vue(),
      {
        name: "inject-csp-meta",
        transformIndexHtml(html) {
          return html.replace(
            '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
            `<meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="${buildRendererCsp(mode, { includeFrameAncestors: false })}" />`
          );
        },
      },
      ...electronPlugins,
    ],
    resolve: {
      alias: {
        "@": resolve(__dirname, "src"),
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        output: {
          manualChunks: {
            "vendor-vue": ["vue", "vue-router"],
            "vendor-element-plus": ["element-plus", "@element-plus/icons-vue"],
            "vendor-excel": ["exceljs"],
            "vendor-utils": ["dayjs"],
          },
        },
      },
    },
    server: {
      port: 2510,
      host: "0.0.0.0",
      // open: true,
    },
  };
});
