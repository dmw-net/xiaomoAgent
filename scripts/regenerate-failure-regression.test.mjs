/**
 * 重新生成的失败/重试主线回归。
 *
 * 钉住四条不可退化的规则：
 *   1. 候选生成失败时 canonical 旧回答、原 message id 与版本存档都不动；
 *   2. 失败后的普通“重试”仍是版本化重答，成功回答必须进入 variants；
 *   3. 较早轮次成功时原位更新，后续对话顺序与 message id 不被打乱；
 *   4. 取消只清候选；旧版脏数据（variants 有 A、canonical 缺失）能在下次重试后补齐。
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const temp = mkdtempSync(join(tmpdir(), "xiaomo-regen-failure-"));
const tempRoot = resolve(tmpdir());
const resolved = resolve(temp);
if (!resolved.startsWith(tempRoot + sep)) throw new Error("unsafe temp path");
process.env.DATA_DIR = temp;
process.env.DB_PATH = join(temp, "regression.db");
process.env.MEDIA_DIR = join(temp, "media");
process.env.MODEL_MODE = "openai";
process.env.MODEL_API_KEY = "test-key";
process.env.MODEL_BASE_URL = "http://fake.test/v1";
process.env.PROACTIVE_ENABLED = "false";

let mode = "ok";
let reply = "A";
let modelCalls = 0;
globalThis.fetch = async (_input, init) => {
  modelCalls += 1;
  if (mode === "fail") {
    return new Response(JSON.stringify({ error: { message: "forced HTTP 400" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  if (mode === "slow") {
    await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(resolvePromise, 900);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        rejectPromise(new DOMException("The operation was aborted.", "AbortError"));
      }, { once: true });
    });
  }
  return new Response(JSON.stringify({
    choices: [{ message: { content: reply }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { "content-type": "application/json" } });
};

const mod = (rel) => import(pathToFileURL(join(process.cwd(), rel)).href);
const { updateModel } = await mod("src/settings/settings.ts");
const { ensureDefaultContact, updateContact } = await mod("src/chat/contacts.ts");
const {
  createTurn, getTurn, respondToTurn, retryTurn, cancelTurn, ensureTurnVariants, setTurnVariant,
  insertMessage, editAndRegenerate, sweepStaleTurns, retractMessage, deleteMessage, repairTurnVariantArchives,
} = await mod("src/chat/agent.ts");
const { db, q } = await mod("src/core/db.ts");

updateModel({
  mode: "openai", baseUrl: "http://fake.test/v1", apiKey: "test-key", name: "mock",
  caps: { tools: false, vision: false, thinking: false, thinkingOnly: false, customProtocol: false },
});
ensureDefaultContact();
updateContact("default", {
  features: { memoryExtract: false, recap: false, consolidate: false, splitReply: false, lifeline: false },
});
const cid = "default";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitTerminal = async (id) => {
  for (let i = 0; i < 240; i += 1) {
    const s = getTurn(id)?.status;
    if (s === "done" || s === "failed" || s === "cancelled") return;
    await sleep(25);
  }
  throw new Error(`turn timeout: ${id}`);
};
const chatRows = (id) => q(
  `SELECT id, text, variant_index, variant_count FROM messages
   WHERE turn_id = ? AND role = 'assistant' AND kind = 'chat' ORDER BY id`,
).all(id);
const allRows = () => q(
  `SELECT id, role, text, turn_id FROM messages WHERE contact_id = ? ORDER BY id`,
).all(cid);
const variantsOf = (id) => {
  const turn = getTurn(id);
  return {
    index: turn?.variant_index ?? 0,
    list: turn?.variants ? JSON.parse(turn.variants) : [],
  };
};
const goOk = (text) => { mode = "ok"; reply = text; };
const goFail = () => { mode = "fail"; };

let checks = 0;
const check = (label, ok, detail = "") => {
  checks += 1;
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) throw new Error(label + (detail ? ` (${detail})` : ""));
};

console.log("[1] 最新轮：失败保留 A，重试 B 进入版本链，C 后仍可切回 B");
const latest = "latest-regen";
goOk("A-original");
createTurn({ id: latest, channel: "web", text: "最新问题", contactId: cid });
await respondToTurn(getTurn(latest), {});
await waitTerminal(latest);
const original = chatRows(latest);
check("初始只有 A", original.length === 1 && original[0]?.text === "A-original", JSON.stringify(original));
check("初始未建立历史存档", variantsOf(latest).list.length === 0);
check("成功后 attempt 状态已清空", getTurn(latest)?.active_attempt_id == null && getTurn(latest)?.active_attempt_meta == null);

goFail();
await retryTurn(latest, { regenerate: true });
await waitTerminal(latest);
const failed = getTurn(latest);
const afterFailure = chatRows(latest);
check("失败后 canonical A 仍原位保留", afterFailure.length === 1 && afterFailure[0]?.id === original[0]?.id && afterFailure[0]?.text === "A-original", JSON.stringify(afterFailure));
check("失败后版本存档不变", variantsOf(latest).list.length === 0);
check("turn 可显示失败，但 reply 仍保留旧回答", failed.status === "failed" && failed.reply === "A-original", `${failed.status}/${String(failed.reply)}`);

goOk("B-retry");
await retryTurn(latest);
await waitTerminal(latest);
const afterB = chatRows(latest);
const variantsB = variantsOf(latest);
check("普通重试成功后 canonical 是 B", afterB.length === 1 && afterB[0]?.text === "B-retry", JSON.stringify(afterB));
check("A、B 都进入版本链且 active=B", variantsB.list.length === 2 && variantsB.list[0]?.texts[0] === "A-original" && variantsB.list[1]?.texts[0] === "B-retry" && variantsB.index === 1, JSON.stringify(variantsB));
check("B 显示 2/2", afterB[0]?.variant_count === 2 && afterB[0]?.variant_index === 1, JSON.stringify(afterB[0]));

goOk("C-regenerate");
await retryTurn(latest, { regenerate: true });
await waitTerminal(latest);
const afterC = chatRows(latest);
const variantsC = variantsOf(latest);
check("再次重答得到 C，版本链是 A/B/C", variantsC.list.map((v) => v.texts[0]).join(",") === "A-original,B-retry,C-regenerate" && variantsC.index === 2, JSON.stringify(variantsC));
check("C 显示 3/3", afterC[0]?.text === "C-regenerate" && afterC[0]?.variant_count === 3 && afterC[0]?.variant_index === 2, JSON.stringify(afterC[0]));
setTurnVariant(latest, 1);
check("切上一版能看到此前真实展示过的 B", chatRows(latest)[0]?.text === "B-retry", JSON.stringify(chatRows(latest)));
setTurnVariant(latest, 2);

console.log("[2] 较早轮次：失败保留原位，重试成功仍原位更新");
const oldTurn = "older-turn";
const laterTurn = "later-turn";
goOk("D-old");
createTurn({ id: oldTurn, channel: "web", text: "旧问题", contactId: cid });
await respondToTurn(getTurn(oldTurn), {});
await waitTerminal(oldTurn);
const oldChatId = chatRows(oldTurn)[0].id;
goOk("E-later");
createTurn({ id: laterTurn, channel: "web", text: "后面的问题", contactId: cid });
await respondToTurn(getTurn(laterTurn), {});
await waitTerminal(laterTurn);
const laterChatId = chatRows(laterTurn)[0].id;
check("后一轮消息 id 在旧回答之后", laterChatId > oldChatId, `${oldChatId} -> ${laterChatId}`);

goFail();
await retryTurn(oldTurn, { regenerate: true });
await waitTerminal(oldTurn);
check("旧轮失败后原回答和 id 不动", chatRows(oldTurn)[0]?.id === oldChatId && chatRows(oldTurn)[0]?.text === "D-old", JSON.stringify(chatRows(oldTurn)));
goOk("F-old-retry");
await retryTurn(oldTurn);
await waitTerminal(oldTurn);
const oldAfter = chatRows(oldTurn);
check("旧轮重试成功仍写回原 message id", oldAfter[0]?.id === oldChatId && oldAfter[0]?.text === "F-old-retry", JSON.stringify(oldAfter));
check("旧回答仍排在后续轮次之前", oldAfter[0].id < laterChatId, `${oldAfter[0]?.id} < ${laterChatId}`);
check("旧轮版本链为 D/F", variantsOf(oldTurn).list.map((v) => v.texts[0]).join(",") === "D-old,F-old-retry", JSON.stringify(variantsOf(oldTurn)));
const order = allRows().filter((r) => r.turn_id === oldTurn || r.turn_id === laterTurn);
check("整段顺序没有被更大 id 的新回复打乱", order[0]?.turn_id === oldTurn && order[1]?.turn_id === oldTurn && order[2]?.turn_id === laterTurn && order[3]?.turn_id === laterTurn, JSON.stringify(order));

console.log("[3] 首次生成失败：普通重试仍是首次 1/1，不伪造历史版本");
const initialFail = "initial-fail";
goFail();
createTurn({ id: initialFail, channel: "web", text: "第一次就失败", contactId: cid });
let initialError = "";
try { await respondToTurn(getTurn(initialFail), {}); } catch (error) { initialError = error instanceof Error ? error.message : String(error); }
await waitTerminal(initialFail);
check("首次失败没有 assistant 行与版本存档", Boolean(initialError) && chatRows(initialFail).length === 0 && variantsOf(initialFail).list.length === 0, initialError);
goOk("first-retry-ok");
await retryTurn(initialFail);
await waitTerminal(initialFail);
const firstOk = chatRows(initialFail);
check("首次失败后的重试成为 1/1", firstOk.length === 1 && firstOk[0]?.text === "first-retry-ok" && firstOk[0]?.variant_count === 1, JSON.stringify(firstOk));
check("首次重试不产生历史版本", variantsOf(initialFail).list.length === 0);

console.log("[4] 取消重答：候选清掉，旧回答与版本存档不动");
const cancelTurnId = "cancel-regen";
goOk("G-original");
createTurn({ id: cancelTurnId, channel: "web", text: "取消测试", contactId: cid });
await respondToTurn(getTurn(cancelTurnId), {});
await waitTerminal(cancelTurnId);
const cancelOriginal = chatRows(cancelTurnId)[0];
mode = "slow";
reply = "H-candidate";
await retryTurn(cancelTurnId, { regenerate: true });
for (let i = 0; i < 80 && getTurn(cancelTurnId)?.status !== "running"; i += 1) await sleep(25);
cancelTurn(cancelTurnId);
await waitTerminal(cancelTurnId);
await sleep(150);
check("取消后旧回答仍在", chatRows(cancelTurnId).length === 1 && chatRows(cancelTurnId)[0]?.id === cancelOriginal.id && chatRows(cancelTurnId)[0]?.text === "G-original", JSON.stringify(chatRows(cancelTurnId)));
check("取消后版本存档为空", variantsOf(cancelTurnId).list.length === 0);
check("cancelled 状态仍保留 reply 供接口恢复主线", getTurn(cancelTurnId)?.reply === "G-original", String(getTurn(cancelTurnId)?.reply));

console.log("[5] 旧脏数据修复：variants 有 A 但 canonical 缺失，下次重试补成 A/B");
const dirty = "dirty-regen";
goOk("A-hidden");
createTurn({ id: dirty, channel: "web", text: "旧脏数据", contactId: cid });
await respondToTurn(getTurn(dirty), {});
await waitTerminal(dirty);
ensureTurnVariants(dirty);
q(`DELETE FROM messages WHERE turn_id = ? AND role = 'assistant'`).run(dirty);
q(`UPDATE turns SET status = 'failed', reply = NULL, error = 'legacy broken state' WHERE id = ?`).run(dirty);
check("已构造 canonical 缺失、仅 variants 留 A 的脏状态", chatRows(dirty).length === 0 && variantsOf(dirty).list.length === 1);
goOk("B-repaired");
await retryTurn(dirty);
await waitTerminal(dirty);
const repaired = chatRows(dirty);
const repairedVars = variantsOf(dirty);
check("脏数据重试后 canonical B 恢复为 2/2", repaired.length === 1 && repaired[0]?.text === "B-repaired" && repaired[0]?.variant_count === 2 && repaired[0]?.variant_index === 1, JSON.stringify(repaired));
check("旧 A 没被丢掉，版本链补成 A/B", repairedVars.list.map((v) => v.texts[0]).join(",") === "A-hidden,B-repaired", JSON.stringify(repairedVars));

console.log("[6] 崩溃清扫：只删当前 attempt 候选，旧回答保留");
const crashTurn = "crash-sweep";
goOk("A-before-crash");
createTurn({ id: crashTurn, channel: "web", text: "崩溃测试", contactId: cid });
await respondToTurn(getTurn(crashTurn), {});
await waitTerminal(crashTurn);
const crashOriginal = chatRows(crashTurn)[0];
const crashAttempt = "attempt-crash";
insertMessage({
  channel: "web", role: "assistant", kind: "tool", turnId: crashTurn,
  contactId: cid, attemptId: crashAttempt, text: '{"tool":"unfinished"}',
});
q(
  `UPDATE turns SET status = 'running', active_attempt_id = ?, active_attempt_meta = ? WHERE id = ?`,
).run(crashAttempt, JSON.stringify({ kind: "regenerate" }), crashTurn);
const swept = sweepStaleTurns();
const crashTools = q(`SELECT id FROM messages WHERE turn_id = ? AND attempt_id = ?`).all(crashTurn, crashAttempt);
check("启动清扫命中该轮", swept >= 1, String(swept));
check("候选工具行按 attempt 精确清掉", crashTools.length === 0, JSON.stringify(crashTools));
check("崩溃后旧回答仍在", chatRows(crashTurn)[0]?.id === crashOriginal.id && chatRows(crashTurn)[0]?.text === "A-before-crash", JSON.stringify(chatRows(crashTurn)));
check("失败态可重试且 attempt 已清空", getTurn(crashTurn)?.status === "failed" && getTurn(crashTurn)?.active_attempt_id == null, JSON.stringify(getTurn(crashTurn)));

console.log("[7] 编辑重答失败：用户文本/附件恢复，旧回答保留");
const editTurn = "edit-failure";
goOk("A-edit-original");
createTurn({ id: editTurn, channel: "web", text: "原问题", contactId: cid });
await respondToTurn(getTurn(editTurn), {});
await waitTerminal(editTurn);
const editUser = q(`SELECT id FROM messages WHERE turn_id = ? AND role = 'user' ORDER BY id LIMIT 1`).get(editTurn);
const editAssistant = chatRows(editTurn)[0];
q(`UPDATE messages SET attachments = ? WHERE id = ?`).run(JSON.stringify(["/media/old-edit.png"]), editUser.id);
q(`UPDATE turns SET attachments = ? WHERE id = ?`).run(JSON.stringify(["/media/old-edit.png"]), editTurn);
goFail();
editAndRegenerate({ messageId: editUser.id, text: "改后的问题", attachments: ["/media/new-edit.png"] });
await waitTerminal(editTurn);
const restoredUser = q(`SELECT text, attachments FROM messages WHERE id = ?`).get(editUser.id);
check("失败后用户文本恢复", restoredUser.text === "原问题", JSON.stringify(restoredUser));
check("失败后用户附件恢复", restoredUser.attachments === JSON.stringify(["/media/old-edit.png"]), String(restoredUser.attachments));
check("失败后 turn.text 恢复", getTurn(editTurn)?.text === "原问题", String(getTurn(editTurn)?.text));
check("失败后旧回答仍保留", chatRows(editTurn)[0]?.id === editAssistant.id && chatRows(editTurn)[0]?.text === "A-edit-original", JSON.stringify(chatRows(editTurn)));
check("编辑 attempt 已清空", getTurn(editTurn)?.active_attempt_id == null && getTurn(editTurn)?.active_attempt_meta == null);

console.log("[8] 空回复：判为失败，不覆盖旧回答、不插入空气泡");
const emptyTurn = "empty-regen";
goOk("A-empty-original");
createTurn({ id: emptyTurn, channel: "web", text: "空回复测试", contactId: cid });
await respondToTurn(getTurn(emptyTurn), {});
await waitTerminal(emptyTurn);
const emptyOriginal = chatRows(emptyTurn)[0];
goOk("");
await retryTurn(emptyTurn, { regenerate: true });
await waitTerminal(emptyTurn);
check("空候选判失败", getTurn(emptyTurn)?.status === "failed" && String(getTurn(emptyTurn)?.error).includes("空内容"), String(getTurn(emptyTurn)?.error));
check("空候选没有覆盖旧回答", chatRows(emptyTurn)[0]?.id === emptyOriginal.id && chatRows(emptyTurn)[0]?.text === "A-empty-original", JSON.stringify(chatRows(emptyTurn)));
check("空候选未生成额外历史版本", variantsOf(emptyTurn).list.length === 0, JSON.stringify(variantsOf(emptyTurn)));

console.log("[9] 生成中操作统一拦截；assistant 不允许撤回");
const guardTurn = "guard-turn";
goOk("A-guard");
createTurn({ id: guardTurn, channel: "web", text: "守卫测试", contactId: cid });
await respondToTurn(getTurn(guardTurn), {});
await waitTerminal(guardTurn);
const guardUser = q(`SELECT id FROM messages WHERE turn_id = ? AND role = 'user' ORDER BY id LIMIT 1`).get(guardTurn);
const guardAssistant = chatRows(guardTurn)[0];
q(`UPDATE turns SET status = 'running', active_attempt_id = 'guard-attempt', active_attempt_meta = '{"kind":"regenerate"}' WHERE id = ?`).run(guardTurn);
let guardErr = "";
try { retractMessage(guardUser.id); } catch (error) { guardErr = String(error); }
check("生成中撤回被后端拦截", guardErr.includes("生成中"), guardErr);
let deleteErr = "";
try { deleteMessage(guardUser.id); } catch (error) { deleteErr = String(error); }
check("生成中删除被后端拦截", deleteErr.includes("生成中"), deleteErr);
let variantErr = "";
try { setTurnVariant(guardTurn, 0); } catch (error) { variantErr = String(error); }
check("生成中版本切换被后端拦截", variantErr.includes("生成中"), variantErr);
let editErr = "";
try { editAndRegenerate({ messageId: guardUser.id, text: "生成中编辑" }); } catch (error) { editErr = String(error); }
check("生成中编辑被后端拦截", editErr.includes("还在生成"), editErr);
q(`UPDATE turns SET status = 'done', active_attempt_id = NULL, active_attempt_meta = NULL WHERE id = ?`).run(guardTurn);
let assistantRetractErr = "";
try { retractMessage(guardAssistant.id); } catch (error) { assistantRetractErr = String(error); }
check("assistant 回复不能撤回", assistantRetractErr.includes("assistant"), assistantRetractErr);
check("被拦截的删除没有误删消息", chatRows(guardTurn)[0]?.id === guardAssistant.id, JSON.stringify(chatRows(guardTurn)));

console.log("[10] 旧 bug 的 canonical/存档错位在下次提交时补齐");
const mismatchTurn = "mismatch-regen";
goOk("A-mismatch");
createTurn({ id: mismatchTurn, channel: "web", text: "错位测试", contactId: cid });
await respondToTurn(getTurn(mismatchTurn), {});
await waitTerminal(mismatchTurn);
ensureTurnVariants(mismatchTurn);
const mismatchMsg = chatRows(mismatchTurn)[0];
q(`UPDATE messages SET text = 'B-visible-but-missing' WHERE id = ?`).run(mismatchMsg.id);
q(`UPDATE turns SET reply = 'B-visible-but-missing', status = 'done' WHERE id = ?`).run(mismatchTurn);
check("已构造 variants 只有 A、canonical 为 B 的旧错位", variantsOf(mismatchTurn).list.length === 1 && chatRows(mismatchTurn)[0]?.text === "B-visible-but-missing");
const startupRepairs = repairTurnVariantArchives();
check("启动修复自动把 canonical B 补进版本链", startupRepairs >= 1 && variantsOf(mismatchTurn).list.map((v) => v.texts[0]).join(",") === "A-mismatch,B-visible-but-missing" && variantsOf(mismatchTurn).index === 1, JSON.stringify(variantsOf(mismatchTurn)));
goOk("C-after-repair");
await retryTurn(mismatchTurn, { regenerate: true });
await waitTerminal(mismatchTurn);
const mismatchRepaired = variantsOf(mismatchTurn);
check(
  "错位状态重答后版本链为 A/B/C",
  mismatchRepaired.list.map((v) => v.texts[0]).join(",") === "A-mismatch,B-visible-but-missing,C-after-repair" && mismatchRepaired.index === 2,
  JSON.stringify(mismatchRepaired),
);

console.log(`\n重新生成失败主线回归：${checks} 项全部通过；模型调用 ${modelCalls} 次`);
db.close();
rmSync(temp, { recursive: true, force: true });
