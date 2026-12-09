/**
 * NapCat 自启动生命周期回归。
 *
 * 关键不变量：
 *   1. 自动恢复必须同时满足：已安装、允许自动恢复、记住过登录、至少一位联系人实际走 OneBot；
 *   2. 全局默认 backend 不能替代联系人级覆盖判断；
 *   3. 运行探活与 in-flight 锁避免启动竞态重复 spawn；
 *   4. 开关通过 API 持久化，并在连接面板/连接设置里可见。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempRoot = mkdtempSync(join(tmpdir(), "xiaomo-napcat-lifecycle-"));
process.env.DB_PATH = join(tempRoot, "test.db");
process.env.MEDIA_DIR = join(tempRoot, "media");
process.env.QQ_BACKEND = "official";

const dbModule = await import("../src/core/db.ts");
const contacts = await import("../src/chat/contacts.ts");
const qqModule = await import("../src/channels/qq.ts");
const napcat = await import("../src/channels/napcat.ts");

try {
  assert.equal(napcat.napcatAutoStartEnabled(), true, "默认应保留存量用户的自动恢复体验");
  assert.equal(napcat.setNapcatAutoStart(false), false, "关闭开关应立即返回新值");
  assert.equal(napcat.napcatAutoStartEnabled(), false, "关闭开关应持久化到 kv");
  assert.equal(napcat.setNapcatAutoStart(true), true, "重新开启应生效");
  assert.equal(napcat.napcatAutoStartEnabled(), true, "重新开启应持久化到 kv");

  const base = {
    installed: true,
    autoStartEnabled: true,
    rememberedLogin: true,
    hasEffectiveOneBotContact: true,
  };
  assert.equal(napcat.shouldAutoStartNapcat(base), true, "四项条件齐备才应该自动恢复");
  for (const key of ["installed", "autoStartEnabled", "rememberedLogin", "hasEffectiveOneBotContact"]) {
    assert.equal(
      napcat.shouldAutoStartNapcat({ ...base, [key]: false }),
      false,
      `${key} 不满足时不能自动恢复`,
    );
  }

  // 行为面：全局默认 onebot 被所有联系人覆盖成 official 时，不算“实际有 OneBot 收件人”。
  const contactA = contacts.createContact({ name: "OneBot 备用联系人" });
  const contactB = contacts.createContact({ name: "官方联系人" });
  qqModule.applyQQBackend("onebot");
  qqModule.saveQQBackendForContact(contactA.id, "official");
  qqModule.saveQQBackendForContact(contactB.id, "official");
  const anyEffectiveOneBot = () => contacts.listContacts().some((contact) => qqModule.qqBackendFor(contact.id) === "onebot");
  assert.equal(anyEffectiveOneBot(), false, "全局默认 onebot 不能绕过全部 official 覆盖");
  qqModule.saveQQBackendForContact(contactA.id, "onebot");
  assert.equal(anyEffectiveOneBot(), true, "只要一位联系人有效 backend 是 onebot 就应恢复");

  const indexSource = readFileSync("src/index.ts", "utf8").replace(/\r\n/g, "\n");
  assert(!indexSource.includes('qqUsesBackend("onebot")'), "启动入口不能用全局默认 backend 短路联系人级覆盖");
  assert(indexSource.includes('listContacts().some((contact) => qqBackendFor(contact.id) === "onebot")'),
    "启动入口应按联系人的有效 backend 判断是否有 OneBot 收件人");

  const napcatSource = readFileSync("src/channels/napcat.ts", "utf8").replace(/\r\n/g, "\n");
  assert(napcatSource.includes("shouldAutoStartNapcat(facts)"), "运行时必须复用唯一自启动判据");
  assert(napcatSource.includes('rememberedLogin: readAutoLoginAccount() !== ""'),
    "没记住登录账号时不能自动弹二维码");
  assert(napcatSource.includes("await napcatResponding()"), "spawn 前必须探活，避免重复启动");
  assert(napcatSource.includes("autostartInFlight"), "必须防并发重复拉起");
  assert(napcatSource.includes("lastAutostartError"), "自动恢复失败要进入可查询状态，不能只打日志");

  const routeSource = readFileSync("src/server/routes/channels.ts", "utf8").replace(/\r\n/g, "\n");
  assert(routeSource.includes('action === "set-autostart"'), "API 必须提供持久化自动恢复开关");
  assert(routeSource.includes("setNapcatAutoStart(body.enabled)"), "路由应落到持久化 setter");

  const apiSource = readFileSync("frontend/src/api/qq.ts", "utf8").replace(/\r\n/g, "\n");
  assert(apiSource.includes("autoStart: boolean; rememberedLogin: boolean"), "前端状态必须拿到开关与登录记忆");
  assert(apiSource.includes("setNapcatAutoStart(enabled: boolean)"), "前端 API 必须能修改自动恢复开关");

  const qqSectionSource = readFileSync("frontend/src/features/profile/QQSection.tsx", "utf8").replace(/\r\n/g, "\n");
  assert(qqSectionSource.includes("随小茉自动恢复"), "连接面板必须显示自动恢复开关");
  assert(qqSectionSource.includes("disabled={!nc.rememberedLogin || napcatAutoBusy}"),
    "没记住登录前开关应禁用，避免自动弹二维码");
  assert(qqSectionSource.includes('backend === "onebot" && napcatAutoStartRow(napcat)'),
    "已连接态的连接设置里也要能改这个偏好");

  console.log("NapCat 自启动生命周期回归：全部通过");
} finally {
  dbModule.db.close();
  rmSync(tempRoot, { recursive: true, force: true });
}
