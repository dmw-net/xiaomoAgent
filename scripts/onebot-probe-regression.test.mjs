/**
 * OneBot 协议端连通性自检分级回归。
 *
 * 关键不变量：
 *   1. 探测失败要给出分级原因（端口拒连 / 超时 / 令牌 / 404 / 非 OneBot 响应 / 地址格式 / 未登录），
 *      不能把原始 "fetch failed" 甩给用户；
 *   2. 信封的账号字段必须从 data 里读，HTTP 通着但没登录要判 not_logged_in 而非已连上；
 *   3. 地址填成 WebUI（返回 HTML 或非 OneBot JSON）要判 bad_response；
 *   4. 界面必须展示分级提示并引导「照着修」，地址记忆与协议端获取指引都在。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempRoot = mkdtempSync(join(tmpdir(), "xiaomo-ob-probe-"));
process.env.DB_PATH = join(tempRoot, "test.db");
process.env.MEDIA_DIR = join(tempRoot, "media");
process.env.QQ_BACKEND = "onebot";
process.env.QQ_ONEBOT_HTTP = "http://127.0.0.1:1";

const dbModule = await import("../src/core/db.ts");
const onebot = await import("../src/channels/qq-onebot.ts");

let server;
let port = 0;
let responder = () => ({ status: 200, body: JSON.stringify({ status: "ok", retcode: 0, data: { user_id: "10001", nickname: "小号" } }) });

try {
  // 纯函数分级：每个底层信号都落到唯一原因，且都有可读文案。
  const r = onebot.oneBotFailureReason;
  assert.equal(r({ httpBase: "" }), "empty_addr", "空地址");
  assert.equal(r({ httpBase: "localhost:3000" }), "bad_addr", "缺 scheme 的地址");
  assert.equal(r({ httpBase: "http://127.0.0.1:3000", cause: "fetch failed; cause: ECONNREFUSED" }), "refused", "端口拒连");
  assert.equal(r({ httpBase: "http://127.0.0.1:3000", cause: "This operation was aborted" }), "timeout", "超时");
  assert.equal(r({ httpBase: "http://no-such-host:3000", cause: "getaddrinfo ENOTFOUND" }), "dns", "域名解析失败");
  assert.equal(r({ httpBase: "http://127.0.0.1:6099", status: 404 }), "not_found", "端口上没有 OneBot 服务");
  assert.equal(r({ httpBase: "http://127.0.0.1:3000", status: 401 }), "unauthorized", "HTTP 401 令牌错");
  assert.equal(r({ httpBase: "http://127.0.0.1:3000", retcode: 1404 }), "unauthorized", "retcode 1404 令牌错");
  assert.equal(r({ httpBase: "http://127.0.0.1:3000", status: 500 }), "http_error", "其它 HTTP 错误");
  assert.equal(r({ httpBase: "http://127.0.0.1:3000", body: "<html>webui</html>" }), "bad_response", "返回 HTML");
  assert.equal(r({ httpBase: "http://127.0.0.1:3000", cause: "fetch failed; ECONNRESET" }), "refused", "连接被重置归拒连");
  assert.equal(r({ httpBase: "http://127.0.0.1:3000", cause: "fetch failed" }), "refused", "裸 fetch failed 也归连不上");
  for (const text of Object.values(onebot.ONEBOT_REASON_TEXT)) {
    assert(typeof text === "string", "每个分级都有文案");
  }
  assert.notEqual(onebot.ONEBOT_REASON_TEXT.refused, onebot.ONEBOT_REASON_TEXT.unauthorized, "拒连与令牌错文案要能区分");

  // 实测 onebotLoginInfo 各形态响应
  server = createServer((req, res) => {
    const out = responder();
    res.writeHead(out.status, { "content-type": "application/json" });
    res.end(out.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const setBase = (httpBase) => onebot.applyOnebotSettings({ httpBase, token: "" });
  setBase(base);
  let info = await onebot.onebotLoginInfo();
  assert.equal(info.reachable, true, "正常 OneBot 信封应判连上");
  assert.equal(info.userId, "10001", "账号从 data 里读");
  assert.equal(info.nickname, "小号");
  assert.equal(info.reason, "ok");

  responder = () => ({ status: 200, body: JSON.stringify({ status: "ok", retcode: 0, data: {} }) });
  info = await onebot.onebotLoginInfo();
  assert.equal(info.reachable, false, "HTTP 通但没登录不能判连上");
  assert.equal(info.reason, "not_logged_in", "应判未登录");
  assert(info.error.includes("扫码登录"), "未登录文案引导扫码");

  responder = () => ({ status: 200, body: "<html>WebUI</html>" });
  info = await onebot.onebotLoginInfo();
  assert.equal(info.reason, "bad_response", "填成 WebUI 地址要判不像协议端");

  responder = () => ({ status: 200, body: JSON.stringify({ status: "failed", retcode: 1404, msg: "token error" }) });
  info = await onebot.onebotLoginInfo();
  assert.equal(info.reason, "unauthorized", "令牌错要从 retcode 分出来");

  responder = () => ({ status: 404, body: "Not Found" });
  info = await onebot.onebotLoginInfo();
  assert.equal(info.reason, "not_found", "404 要判端口上没有 OneBot 服务");

  responder = () => ({ status: 200, body: "" });
  await new Promise((resolve) => server.close(resolve));
  server = undefined;
  info = await onebot.onebotLoginInfo();
  assert.equal(info.reachable, false, "协议端关掉后不能判连上");
  assert.equal(info.reason, "refused", "端口关闭应判拒连");
  assert(!info.error.includes("fetch failed"), "不能把原始 fetch failed 甩给用户");

  setBase("bad-address");
  info = await onebot.onebotLoginInfo();
  assert.equal(info.reason, "bad_addr", "格式错的地址不发起请求，直接判 bad_addr");

  // 界面自检展示 + 官方推荐 + 获取指引的静态闸门
  const qqSection = readFileSync("frontend/src/features/profile/QQSection.tsx", "utf8").replace(/\r\n/g, "\n");
  assert(qqSection.includes("{obStatus.error} {oneBotRepairHint(obStatus.reason)}"), "连接面板必须展示分级自检与照着修建议");
  assert(qqSection.includes("官方机器人 <span className=\"qq-backend-rec\">推荐</span>"), "官方机器人必须标为推荐");
  assert(qqSection.includes("怎么准备协议端？"), "必须提供协议端获取指引");
  assert(qqSection.includes("地址已记住，正在探测…"), "保存即探测并给记忆反馈");

  console.log("OneBot 连通性自检分级回归：全部通过");
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  dbModule.db.close();
  rmSync(tempRoot, { recursive: true, force: true });
}
