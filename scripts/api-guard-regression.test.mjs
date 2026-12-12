/**
 * 接口边界的回归测试（第三方测试报告 TEST_REPORT.md 的四条缺陷）。
 *
 * 运行：node --experimental-sqlite scripts/api-guard-regression.test.mjs
 *
 * 钉住四件事，都是「输入形状/归属判断」这类容易复发的地方：
 *   1. 长正文不许静默截断——以前 /api/say 直接 slice(0, 4000)，5000 字的粘贴只剩前
 *      4000 字，末尾的追问凭空消失；现在正文原样落库，长度交给模型侧判断。
 *   2. 处理单的户主校验——GET 查、cancel/retry/variant 不查曾是两条口径，B 的界面
 *      能停掉 A 正在生成的回答、还能把 A 失败的那一轮重新提交。
 *   3. 合法 JSON `null` 不许冒 500——以前 `body.text` 抛 TypeError，响应里带实现细节。
 *   4. 图片上传按字节魔数认类型——声明 image/png 的垃圾字节曾被 200 收下，
 *      留下一个永远打不开的 .png。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "xiaomo-api-guard-test-"));
process.env.DB_PATH = join(root, "xiaomo.db");
process.env.MEDIA_DIR = join(root, "media");
process.env.SKILLS_DIR = join(root, "skills");
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.MODEL_MODE = "echo";
process.env.PROACTIVE_ENABLED = "false";
delete process.env.DATA_DIR;

const { createHttpServer } = await import("../src/server.ts");
// /api/say 走的是通道收件口，没注册 web 通道会直接 503；这是入口的装配责任，
// 与路由逻辑无关（生产在 src/index.ts 里注册）。
const { registerChannel } = await import("../src/channels/types.ts");
const { webChannel } = await import("../src/channels/web.ts");

registerChannel(webChannel);

const server = createHttpServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const address = server.address();
assert(address && typeof address === "object", "测试服务器没有拿到端口");
const base = `http://127.0.0.1:${address.port}`;

const getJson = async (path) => (await fetch(base + path)).json();
const post = async (path, body) => {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const say = (text, cid) => post(`/api/say${cid ? `?contactId=${cid}` : ""}`, { text });

/** 直接读库里的轮次状态：接口断言只看响应，状态变化必须回到真相。 */
const turnStatus = async (id) => (await getJson(`/api/turn/${id}?contactId=default`)).status;

const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

try {
  // ── 1. 长正文：原样落库，不截断、不设「聊天长度上限」 ──────────────
  // 曾经的真实现场：5000 字（超过旧的 4000 硬切）末尾的 END-MARKER 会凭空消失。
  const fiveK = "长".repeat(4999) + "END-MARKER";
  const accepted = await say(fiveK);
  assert.equal(accepted.status, 202, "长消息应当照收");
  await new Promise((r) => setTimeout(r, 300));
  const stored = (await getJson("/api/messages?all=1")).messages.filter((m) => m.role === "user").pop();
  assert.equal(stored.text.length, fiveK.length, "落库正文长度必须与提交的一致，不能被砍到 4000");
  assert.ok(stored.text.endsWith("END-MARKER"), "正文末尾不能被截掉");

  // 一整份长文（约 150KB）也不该在入口被拦：放不放得下是模型侧的事，
  // 应用层只负责不偷偷砍字（请求体兜底是 1MB，与正文长度无关）。
  const longDoc = "长".repeat(50_000) + "DOC-END";
  const longAccepted = await say(longDoc);
  assert.equal(longAccepted.status, 202, "长文也要照收，长度交给模型侧判断");
  await new Promise((r) => setTimeout(r, 300));
  const storedLong = (await getJson("/api/messages?all=1")).messages.filter((m) => m.role === "user").pop();
  assert.equal(storedLong.text.length, longDoc.length, "5 万字正文也要原样落库");
  assert.ok(storedLong.text.endsWith("DOC-END"), "长文末尾不能被截掉");

  // ── 2. 处理单户主校验：跨联系人读/停/重试一律 404，且不动别人的状态 ──
  const other = await post("/api/contacts", { name: "越权测试B" });
  assert.equal(other.status, 200);
  const otherId = other.body.contact?.id ?? other.body.id;
  assert.ok(typeof otherId === "string" && otherId !== "", "应当建出一个联系人用于越权测试");

  const turnId = (await say("这一轮属于默认联系人")).body.turnId;
  assert.ok(typeof turnId === "string" && turnId !== "");
  await new Promise((r) => setTimeout(r, 300));

  assert.equal((await fetch(`${base}/api/turn/${turnId}?contactId=${otherId}`)).status, 404,
    "别人查这一轮必须 404");

  // 不存在的处理单必须**立刻** 404：曾经这里因为把 getTurn 的 null 当 undefined 判，
  // 「不存在」会绕过归属比较、调用方以为响应已发完，请求一直挂到超时。
  const missing = await fetch(`${base}/api/turn/not-exist?contactId=default`);
  assert.equal(missing.status, 404, "不存在的处理单要立刻 404，不能挂住不回包");
  assert.equal((await post("/api/turn/not-exist/retry?contactId=default", {})).status, 404,
    "不存在的处理单重试要 404");

  // 造一个「在飞」的轮次：cancel 只认 queued/running，echo 模式下手动置位即可。
  const { db } = await import("../src/core/db.ts");
  db.prepare("UPDATE turns SET status = 'running', finished_at = NULL WHERE id = ?").run(turnId);
  const cancelForeign = await post(`/api/turn/${turnId}/cancel?contactId=${otherId}`, {});
  assert.equal(cancelForeign.status, 404, "跨联系人 cancel 必须 404（以前是 200 并把别人的回答停掉）");
  assert.equal(await turnStatus(turnId), "running", "越权 cancel 不能改别人的轮次状态");

  const cancelOwn = await post(`/api/turn/${turnId}/cancel?contactId=default`, {});
  assert.equal(cancelOwn.status, 200, "户主自己停必须照旧可用");
  assert.equal(await turnStatus(turnId), "cancelled");

  // 失败轮的重试：越权不许提交，户主自己照旧 202。
  db.prepare("UPDATE turns SET status = 'failed', error = '测试用失败' WHERE id = ?").run(turnId);
  const retryForeign = await post(`/api/turn/${turnId}/retry?contactId=${otherId}`, {});
  assert.equal(retryForeign.status, 404, "跨联系人 retry 必须 404（以前是 202 并重提交别人的轮次）");
  assert.equal(await turnStatus(turnId), "failed", "越权 retry 不能把别人的轮次拉起来");

  const variantForeign = await post(`/api/turn/${turnId}/variant?contactId=${otherId}`, { index: 0 });
  assert.equal(variantForeign.status, 404, "跨联系人切版本必须 404");

  const retryOwn = await post(`/api/turn/${turnId}/retry?contactId=default`, {});
  assert.equal(retryOwn.status, 202, "户主自己重试必须照旧可用");

  // ── 3. 合法 JSON null：稳定 400，不许冒 500 和实现细节 ──────────────
  for (const path of ["/api/say", "/api/settings", "/api/contacts"]) {
    const res = await post(path, "null");
    assert.equal(res.status, 400, `${path} 收到 JSON null 应当是 400`);
    assert.doesNotMatch(res.body.error ?? "", /Cannot read propert/, `${path} 不能把实现错误漏给客户端`);
  }

  // ── 4. 图片上传：按字节认类型，声明头不算数 ────────────────────────
  const junk = await fetch(`${base}/api/media`, {
    method: "POST", headers: { "content-type": "image/png" }, body: Buffer.from("not-an-image"),
  });
  assert.equal(junk.status, 400, "不是图片的字节必须被拒（以前 200 收下，留下打不开的 .png）");

  const realPng = await fetch(`${base}/api/media`, {
    method: "POST", headers: { "content-type": "image/png" }, body: pngBytes,
  });
  assert.equal(realPng.status, 200, "真 PNG 必须照收");
  assert.match((await realPng.json()).url ?? "", /\.png$/, "落盘扩展名按魔数来");

  // 声明 jpeg、实际是 png：以字节为准，扩展名跟着字节走（否则浏览器按 image/jpeg 解码失败）。
  const mislabeled = await fetch(`${base}/api/media`, {
    method: "POST", headers: { "content-type": "image/jpeg" }, body: pngBytes,
  });
  assert.equal(mislabeled.status, 200);
  assert.match((await mislabeled.json()).url ?? "", /\.png$/, "扩展名必须由魔数决定，不信请求头");

  console.log("接口边界回归测试：全部通过");
} finally {
  server.close();
  const { db } = await import("../src/core/db.ts").catch(() => ({ db: null }));
  db?.close?.();
  rmSync(root, { recursive: true, force: true });
}
