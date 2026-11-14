/**
 * 安装布局回归：捆包版后端在「安装包布局」下必须能发得出前端页面。
 *
 * 复现的真实事故（v0.3.4 / v0.3.5 两版都中）：目录分层重构把 pages.ts 的相对深度
 * 从 `../frontend/dist` 改成 `../../../frontend/dist`，dev 里正好命中仓库根，捆包里
 * server.mjs 落在 backend/src/，三级向上跳出安装目录——文件明明就在
 * backend/frontend/dist/index.html，用户装好却看到「前端还没构建」页。
 * smoke 只跑源码版（import server.ts），永远测不出捆包布局；这条回归补的就是那一格：
 * 把 dist-desktop/server.mjs 摆成 make-manifest 同款布局（backend/src + backend/frontend/dist），
 * 真启动、真请求 / 与 /assets/*。
 *
 * dist-desktop/server.mjs 不存在（没跑过打包）时整条跳过：check 不能强求人人先打一次包。
 *
 * 运行：node --experimental-sqlite scripts/install-layout-regression.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const repo = resolve(import.meta.dirname, "..");
const serverMjs = join(repo, "dist-desktop", "server.mjs");
const assetKeyFile = join(repo, "dist-desktop", "asset-key.txt");
const distDir = join(repo, "frontend", "dist");

if (!existsSync(serverMjs) || !existsSync(assetKeyFile)) {
  console.log("· dist-desktop/server.mjs 不存在（未打包），跳过安装布局回归");
  process.exit(0);
}

// ── 摆出 make-manifest 同款安装布局 ───────────────────────────────
const stage = mkdtempSync(join(tmpdir(), "xiaomo-install-layout-"));
const backendDir = join(stage, "backend");
const dataDir = join(stage, "data");
mkdirDeep(join(backendDir, "src"));
mkdirDeep(join(dataDir));
cpSync(serverMjs, join(backendDir, "src", "server.mjs"));
// frontend/dist 整棵拷（index.html + assets/**）：静态资源也要真能发出来。
cpSync(distDir, join(backendDir, "frontend", "dist"), { recursive: true });
writeFileSync(join(stage, "desktop.json"), "{}");

function mkdirDeep(dir) {
  try { mkdirSync(dir, { recursive: true }); } catch { /* 已存在就算了 */ }
}

// 挑一个空闲端口：绑 0 拿到号就松手，把这个号交给被测进程。
const port = await new Promise((resolvePort, reject) => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1", () => {
    const picked = probe.address().port;
    probe.close(() => resolvePort(picked));
  });
  probe.on("error", reject);
});

const assetKey = readFileSync(assetKeyFile, "utf8").replace(/\s+/g, "");
const child = spawn(process.execPath, ["--experimental-sqlite", join(backendDir, "src", "server.mjs"), "--config", join(stage, "desktop.json")], {
  env: {
    ...process.env,
    XM_ASSET_KEY: assetKey,
    DATA_DIR: dataDir,
    DB_PATH: join(dataDir, "xiaomo.db"),
    MEDIA_DIR: join(stage, "media"),
    PORT: String(port),
    HOST: "127.0.0.1",
    PROACTIVE_ENABLED: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", () => {});
let stderrText = "";
child.stderr.on("data", (chunk) => { stderrText += String(chunk); });

let childExited = false;
child.on("exit", () => { childExited = true; });

try {
  // ── 等 /healthz 就绪（捆包启动要建库，给足轮询窗口） ─────────────
  let healthy = false;
  for (let waited = 0; waited < 30_000 && !healthy && !childExited; waited += 250) {
    await new Promise((r) => setTimeout(r, 250));
    healthy = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok).catch(() => false);
  }
  assert.equal(childExited, false, `捆包版启动即崩：\n${stderrText.slice(-2000)}`);
  assert.ok(healthy, "捆包版 30 秒内没起来（/healthz 不通）");

  // ── 核心断言：/ 必须是真页面，绝不是「前端还没构建」提示页 ────────
  const home = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
  assert.ok(!home.includes("前端还没构建"), "捆包版首页还是缺 dist 的提示页——reactDist 探测错了布局");
  assert.ok(home.includes("<!doctype html>"), "首页不是 HTML");
  const assetRef = /\/assets\/index-[A-Za-z0-9_-]+\.js/.exec(home)?.[0];
  assert.ok(assetRef, "首页里找不到 /assets/index-*.js 引用");
  const assetStatus = await fetch(`http://127.0.0.1:${port}${assetRef}`).then((r) => r.status);
  assert.equal(assetStatus, 200, `首页引用的静态资源发不出来：${assetRef} → ${assetStatus}`);

  console.log(`✓ 安装布局回归：捆包版在 backend/src + backend/frontend/dist 布局下正常发页面与静态资源（端口 ${port}）`);
} finally {
  if (!childExited) child.kill();
  await new Promise((r) => setTimeout(r, 300));
  try { rmSync(stage, { recursive: true, force: true }); } catch { /* Windows 句柄晚松就晚删 */ }
}
