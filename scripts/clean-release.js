const fs = require("fs");
const path = require("path");
const readline = require("readline/promises");

const pkg = require("../package.json");

const projectRoot = path.resolve(__dirname, "..");
const releaseRoot = path.join(projectRoot, "release");
const target = path.join(releaseRoot, String(pkg.version));

function assertSafeTarget(targetPath) {
  const resolvedReleaseRoot = path.resolve(releaseRoot);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedReleaseRoot, resolvedTarget);

  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to clean path outside release root: ${resolvedTarget}`);
  }
}

function makeWritable(targetPath) {
  if (!fs.existsSync(targetPath)) return;

  const stat = fs.lstatSync(targetPath);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      makeWritable(path.join(targetPath, entry.name));
    }
    fs.chmodSync(targetPath, 0o777);
    return;
  }

  fs.chmodSync(targetPath, 0o666);
}

function removeTarget(targetPath, retries = 12) {
  fs.rmSync(targetPath, {
    recursive: true,
    force: true,
    maxRetries: retries,
    retryDelay: 750,
  });
}

function explainFailure(error) {
  console.error(`Failed to clean ${target}`);
  console.error(error && error.stack ? error.stack : error);
  console.error("");
  console.error("Common causes on Windows:");
  console.error("1. The previous packaged app is still running.");
  console.error("2. File Explorer, terminal, or editor is opened inside release output.");
  console.error("3. Antivirus or Windows Defender is still scanning the generated exe.");
  console.error("4. The release directory has unusual permissions.");
  console.error("");
  console.error("Close the packaged app and File Explorer windows, wait a few seconds, then retry.");
}

async function confirmOverwrite() {
  if (process.env.RELEASE_OVERWRITE === "1") {
    return true;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`检测到版本 ${pkg.version} 的打包目录已存在：${target}`);
    console.error("当前环境无法交互确认。确认覆盖时请设置 RELEASE_OVERWRITE=1。");
    return false;
  }

  const prompt = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = await prompt.question(
      `检测到版本 ${pkg.version} 的打包目录已存在，确认删除旧产物并重新打包吗？[y/N] `
    );
    const normalizedAnswer = answer.trim().toLowerCase();
    return normalizedAnswer === "y" || normalizedAnswer === "yes";
  } finally {
    prompt.close();
  }
}

async function confirmCleanupRetry() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return true;
  }

  const prompt = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = await prompt.question(
      `清理失败。请关闭所有打开 ${target} 的资源管理器窗口和运行中的程序，按回车重试，输入 N 停止重试。`
    );
    return answer.trim().toLowerCase() !== "n";
  } finally {
    prompt.close();
  }
}

async function main() {
  assertSafeTarget(target);

  if (!fs.existsSync(target)) {
    console.log("当前版本无旧打包产物，继续打包。");
    return;
  }

  if (!(await confirmOverwrite())) {
    console.log("已取消打包，原有产物已保留。");
    process.exitCode = 1;
    return;
  }

  try {
    removeTarget(target);
    console.log("cleaned", target);
  } catch (firstError) {
    if (!(await confirmCleanupRetry())) {
      console.log("已停止清理，未继续打包。");
      process.exitCode = 1;
      return;
    }

    try {
      makeWritable(target);
      removeTarget(target, 30);
      console.log("cleaned", target);
    } catch (secondError) {
      explainFailure(secondError || firstError);
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
