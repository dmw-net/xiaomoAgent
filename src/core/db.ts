// SQLite（Node 内置 node:sqlite，零依赖、无需编译原生模块）。
//
// 为什么用它：MVP 阶段一个文件就够，备份=复制一个文件，无需装数据库服务。
// 上量后的迁移路径：Postgres + pgvector，本文件的表结构可几乎原样搬过去。

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "./config.ts";

const dbFile = resolve(config.dbPath);
mkdirSync(dirname(dbFile), { recursive: true });

function applyPragmas(handle: DatabaseSync): void {
  // WAL：读写并发时不容易互相阻塞（一个进程在写、另一个在查也不卡）。
  handle.exec("PRAGMA journal_mode = WAL");
  // WAL 配 NORMAL 是官方推荐组合：commit 不再逐次 fsync（Windows + 机械盘单次
  // 10~30ms，流式草稿 5Hz 写库时会排队）。语义换得明白：应用崩溃不丢任何已确认
  // 的事务，只有断电/系统崩溃可能丢最后一个 commit——对聊天草稿这种可再生的
  // 中间态完全可接受，真正的持久数据靠 checkpoint 与备份兜底。
  handle.exec("PRAGMA synchronous = NORMAL");
  // 桌面多窗口 = 多进程共享同一个库文件：写冲突时先等而不是立刻抛 SQLITE_BUSY。
  handle.exec("PRAGMA busy_timeout = 5000");
}

/** let 而不是 const：导入失败回滚后需要换一个新的连接（见 reopenDb）。 */
export let db = new DatabaseSync(dbFile);
applyPragmas(db);

/**
 * 语句级缓存：热路径（agent 循环、记忆扫描）同一句 SQL 会被现场 prepare 成千上万次，
 * node:sqlite 每做一次 prepare 都要走一遍 SQL 解析。LRU 收口后重复 SQL 就是 Map 命中。
 *
 * 两条失效纪律：
 * - reopenDb 换了句柄，旧句柄上的 statement 全部作废，必须整表清空；
 * - compactDb 的 VACUUM 重建整个库文件，旧 statement 同样不能再用，清一遍。
 */
const STMT_CACHE_MAX = 512;
const stmtCache = new Map<string, StatementSync>();

export function q(sql: string): StatementSync {
  const hit = stmtCache.get(sql);
  if (hit !== undefined) {
    // LRU：迭代顺序即插入顺序，先删再插等于把它顶到最新。
    stmtCache.delete(sql);
    stmtCache.set(sql, hit);
    return hit;
  }
  const stmt = db.prepare(sql);
  stmtCache.set(sql, stmt);
  if (stmtCache.size > STMT_CACHE_MAX) {
    const oldest = stmtCache.keys().next().value as string | undefined;
    if (oldest !== undefined) stmtCache.delete(oldest);
  }
  return stmt;
}

function dropStmtCache(): void {
  stmtCache.clear();
}

/**
 * 重新打开当前库文件。数据导入会先关掉连接再替换文件；替换失败、旧文件回滚后
 * 如果不重开，进程里剩下的是一个 closed 句柄，之后每个接口都是 "database is not open"。
 */
export function reopenDb(): void {
  try { db.close(); } catch { /* 可能已经关闭 */ }
  db = new DatabaseSync(dbFile);
  applyPragmas(db);
  dropStmtCache(); // 旧句柄上的 statement 全部作废
  console.log("[db] 已重新打开数据库");
}

/**
 * 用户主动清理数据后的物理压缩。
 *
 * SQLite 的 DELETE / UPDATE ... = NULL 只会把页标成空闲，文件大小不会自己变小。
 * 先 checkpoint 把 WAL 落盘并截断，再 VACUUM 重建主库；失败时保留已经完成的清理结果，
 * 只让调用方提示“下次重启或再次清理时再压缩”。
 */
export function compactDb(): boolean {
  let ok = true;
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("VACUUM");
    db.exec("PRAGMA optimize");
  } catch (error) {
    ok = false;
    console.warn("[db] 数据清理完成，但数据库压缩失败：", error instanceof Error ? error.message : String(error));
  }
  // VACUUM 重建了整个库文件：缓存里那些 statement 指向的旧字节布局全部作废，必须清掉。
  if (ok) dropStmtCache();
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch { /* 压缩失败或别的进程正读时留 WAL 也没关系 */ }
  return ok;
}

/** 多语句写必须同生共死：中途抛错回滚，不留半截脏状态。 */
export function withTx<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch { /* 事务已被 SQLite 自动中止 */ }
    throw error;
  }
}

db.exec(`
-- 消息：只放"说过的话"，用于拼最近上下文与界面展示。
-- superseded_at 非空表示这条已不在对话里。superseded_kind 说明是**为什么**不在：
--   'edit'    被一次编辑取代（连同它之后的都作废）→ 界面折叠成一块，可展开查看
--   'retract' 被单独撤回 → 界面显示成「你撤回了一条消息」
-- 两者界面表现不同，所以必须能区分；旧数据的 kind 为 NULL，按 'edit' 处理。
CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  channel         TEXT    NOT NULL DEFAULT 'web',
  role            TEXT    NOT NULL,              -- user | assistant
  text            TEXT    NOT NULL,
  kind            TEXT    NOT NULL DEFAULT 'chat', -- chat | proactive（主动发起）
  created_at      INTEGER NOT NULL,
  superseded_at   INTEGER,
  superseded_kind TEXT
);

-- 一次「用户说话 → 助手回应」的处理单。先建单立即返回，再异步推进。
CREATE TABLE IF NOT EXISTS turns (
  id            TEXT    PRIMARY KEY,
  channel       TEXT    NOT NULL DEFAULT 'web',
  text          TEXT    NOT NULL,
  status        TEXT    NOT NULL,             -- queued | running | done | failed | cancelled（被新消息打断）
  reply         TEXT,
  reasoning_draft TEXT,
  error         TEXT,
  created_at    INTEGER NOT NULL,
  finished_at   INTEGER,
  superseded_at INTEGER
);

-- 关系事件：这套记忆只存"状态与承诺"，不存原始聊天记录。
-- content 是一句话事实，例如「用户答应周日一起吃饭」「用户偏好咸口」。
CREATE TABLE IF NOT EXISTS memory_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT    NOT NULL,            -- promise | preference | fact | mood | plan
  subject      TEXT    NOT NULL DEFAULT '',
  content      TEXT    NOT NULL,
  weight       REAL    NOT NULL DEFAULT 1,  -- 重要度，越高越容易被想起
  source_turn  TEXT,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_messages_created ON messages (created_at);
CREATE INDEX IF NOT EXISTS idx_memory_created   ON memory_events (created_at);

-- 主动性任务：借鉴参考项目——判断一次，带着具体观察落成一条定时任务，
-- 到点执行、执行留痕。用户能在状态页看到「联系人接下来想做什么、为什么」。
CREATE TABLE IF NOT EXISTS proactive_tasks (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  focus          TEXT    NOT NULL DEFAULT '',  -- 下次检查时想关注的点（模型生成的观察）
  due_at         INTEGER NOT NULL,             -- 到期时间戳
  status         TEXT    NOT NULL DEFAULT 'pending', -- pending | done | failed | skipped | cancelled
  postpone_count INTEGER NOT NULL DEFAULT 0,   -- 免打扰顺延次数（防止无限顺延）
  result         TEXT,                          -- 执行结果（说了什么 / 为什么没说）
  error          TEXT,                          -- 失败原因（失败必须可见）
  created_at     INTEGER NOT NULL,
  finished_at    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_proactive_due ON proactive_tasks (status, due_at);

-- 主动性节拍：care 的「下次什么时候想、想什么」是一行状态，不是队列里的一条任务。
--
-- 职责分开，调度与台账互不干扰：
--   proactive_state  = care 自己的节拍（每联系人一行，由模型决定下次几分钟后）
--   proactive_tasks  = 必须兑现的承诺（reminder）、用户手建的计划、执行留痕
-- 调度器只认两者的最小值 —— 见 mind/proactive.ts 的 nextWakeAt()。
CREATE TABLE IF NOT EXISTS proactive_state (
  contact_id    TEXT PRIMARY KEY,
  next_check_at INTEGER NOT NULL,            -- 下次想这件事的时间戳（免打扰在排期时一次跳过）
  focus         TEXT    NOT NULL DEFAULT '', -- 下次想关注什么（上一轮判断留下的观察）
  updated_at    INTEGER NOT NULL
);

-- 联系人：一个联系人 = 一段独立的关系（人格 + 记忆 + 对话完全隔离）。
-- type 留 group 口子（群聊：一个会话多个参与者），当前只实现 single。
CREATE TABLE IF NOT EXISTS contacts (
  id          TEXT PRIMARY KEY,
  type        TEXT    NOT NULL DEFAULT 'single',
  name        TEXT    NOT NULL,
  card        TEXT    NOT NULL,            -- CharacterCard JSON（identity/background/relationship/name）
  created_at  INTEGER NOT NULL,
  archived_at INTEGER                          -- 归档而非删除（人格数据不可再生）
);

-- 会话：一个联系人有一段时间应用/微信/QQ 私聊共用的主会话，以及各自隔离的 QQ 群。
-- openid / group_openid 只放在 external_id，内部一律用稳定 id 关联。
CREATE TABLE IF NOT EXISTS conversations (
  id                 TEXT PRIMARY KEY,
  contact_id         TEXT NOT NULL,
  channel            TEXT NOT NULL,             -- web | wechat | qq
  kind               TEXT NOT NULL,             -- private | group
  external_id        TEXT NOT NULL DEFAULT '',
  account_id         TEXT NOT NULL DEFAULT '',  -- QQ BotAccount id；本地/微信为空
  title              TEXT NOT NULL DEFAULT '',  -- 界面显示名：自动读取值或用户自定义值
  title_source       TEXT NOT NULL DEFAULT 'auto', -- auto | custom；custom 永不被平台事件覆盖
  auto_title         TEXT NOT NULL DEFAULT '',  -- 最近一次平台群名；用于恢复自动名称
  left_at            INTEGER,                    -- QQ 群：机器人被移出/群解散的时间；null=仍在群内
  enabled            INTEGER NOT NULL DEFAULT 1,
  summary            TEXT NOT NULL DEFAULT '',
  summary_updated_at INTEGER,
  summary_upto       INTEGER,
  last_message_at    INTEGER,
  created_at         INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_identity
  ON conversations (contact_id, channel, kind, external_id, account_id);
CREATE INDEX IF NOT EXISTS idx_conversations_contact
  ON conversations (contact_id, created_at);

-- 键值表：模型/角色卡设置与各能力配置档、助手工作区注册表、微信绑定与游标、
-- 多进程当家心跳，以及运行状态（例如记忆抽取连续失败次数）。
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 多进程共库时「谁来跑后台副作用」的租约。单独一张表而不是塞进 kv：
-- 抢租约必须靠一条带 WHERE 的 UPSERT 原子完成，而 kv.v 是字符串，比不了时间戳。
-- id 是 fencing token：续租与交还都只认自己那一行，抢不回别人的锁。
CREATE TABLE IF NOT EXISTS instance_lease (
  k   TEXT    PRIMARY KEY,
  id  TEXT    NOT NULL,
  pid INTEGER NOT NULL,
  at  INTEGER NOT NULL
);

-- 媒体回收站：用户主动清理的未引用文件先移到这里，7 天内可恢复。
-- 文件本体在 media/.trash/，这里只记恢复与过期清理需要的元数据。
CREATE TABLE IF NOT EXISTS media_trash (
  name          TEXT    PRIMARY KEY,
  url           TEXT    NOT NULL,
  size          INTEGER NOT NULL,
  original_mtime INTEGER NOT NULL,
  trashed_at    INTEGER NOT NULL,
  original_rel_path TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_media_trash_time ON media_trash (trashed_at);

-- 图片理解描述缓存：按图片内容 hash、视觉端点和提示词版本复用；与聊天原文分开存。
CREATE TABLE IF NOT EXISTS image_descriptions (
  asset_hash     TEXT NOT NULL,
  vision_scope   TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model          TEXT NOT NULL,
  description    TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (asset_hash, vision_scope, prompt_version)
);


-- ── 服务端持久出盒箱：T1 投递不丢 ────────────────────
CREATE TABLE IF NOT EXISTS outbound_deliveries (
  id            TEXT PRIMARY KEY,
  contact_id    TEXT NOT NULL,
  conversation_id TEXT NOT NULL,       -- NULL = global/local 会话，群则带真实 group id
  channel       TEXT NOT NULL,         -- qq | wechat | web
  text          TEXT NOT NULL,
  segments      TEXT,                  -- JSON array，保留原本的气泡分条
  attachments   TEXT,                  -- JSON array of /media URLs
  attachment_meta TEXT,                -- JSON metadata for attachments
  kind          TEXT NOT NULL DEFAULT 'chat', -- chat | proactive
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | in_flight | delivered | failed | dead_letter | expired | ignored
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 6,
  tier          TEXT NOT NULL DEFAULT 'interactive', -- interactive | proactive | background | best-effort
  freshness_at  INTEGER,               -- deliveryExpiry(createdAt, tier)
  source_message_id TEXT,              -- 平台消息 id：QQ 被动回复窗口/群里引用
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  scheduled_at  INTEGER,               -- next send time (for backoff)
  delivered_at  INTEGER,
  failed_at     INTEGER,
  ignored_at    INTEGER,
  reason        TEXT                   -- human-readable failure reason
);
CREATE INDEX IF NOT EXISTS idx_outbound_pending ON outbound_deliveries(status, scheduled_at) WHERE status IN ('pending', 'failed');
CREATE INDEX IF NOT EXISTS idx_outbound_contact ON outbound_deliveries(contact_id, created_at DESC);
-- 过期自动丢弃：超过 freshness_at 且 attempts >= max_attempts 的标记 expired
`);

export function kvGet(key: string): string | null {
  const row = db.prepare("SELECT v FROM kv WHERE k = ?").get(key) as { v: string } | undefined;
  return row?.v ?? null;
}

export function kvSet(key: string, value: string): void {
  db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(key, value);
}

/**
 * 比较并交换：只有当库里的值与 expected 完全一致时才写入 value。
 *
 * 比对与落盘在同一条 SQL 里完成，SQLite 保证原子——不需要额外加锁，也就不会出现
 * 「先 SELECT 再 UPDATE」那种两个进程同时读到旧值、各自以为自己是唯一写者的窗口。
 * expected 传 null 表示「这条记录原本不存在」。
 *
 * 返回 true = 写入成功；false = 期间被别人改过（调用方应重读后重试）。
 */
export function kvSwap(key: string, expected: string | null, value: string): boolean {
  if (expected === null) {
    // 只有真正插入了一行才算成功：记录已经存在说明别人先写进去了。
    const inserted = db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO NOTHING").run(key, value);
    return Number(inserted.changes) === 1;
  }
  const updated = db.prepare("UPDATE kv SET v = ? WHERE k = ? AND v = ?").run(value, key, expected);
  return Number(updated.changes) === 1;
}

// 迁移记账：当前结构靠 ensureColumn 增量补列（幂等），这个号留给未来
// 需要"知道旧库处在哪个版本"才能做的破坏性迁移。
if (kvGet("schema_version") === null) kvSet("schema_version", "1");

/**
 * 轻量迁移：列不存在就加上。
 * MVP 不引入迁移框架，但所有结构变更都走这个函数——
 * 好处是老的数据库文件不用删也能继续用（用户的数据不会被清掉）。
 */
export function ensureColumn(table: string, column: string, ddl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((item) => item.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  console.log(`[db] 已补充字段 ${table}.${column}`);
}

// turn_id 用来把消息归属到具体那轮处理单：重试时才不会重复写一遍用户消息。
ensureColumn("messages", "turn_id", "turn_id TEXT");
// 模型这一轮的思考原文：只给界面折叠回看，滚动窗口外置 NULL（见 agent.ts trimReasoningWindow）。
// 刻意不进 recentMessages 的列白名单 —— 思考内容绝不能被回放进上下文。
ensureColumn("messages", "reasoning", "reasoning TEXT");
// 工具卡的可展开详情（搜到的条目 / 抓到的正文摘要 / 技能正文）：同样只给界面回看，
// 不进上下文回放，且每联系人只保留最近若干轮（滚出即 NULL，见 agent.ts trimToolDetailWindow）。
ensureColumn("messages", "tool_detail", "tool_detail TEXT");

// 这一轮回复的生成速度（token/秒）：只挂在该轮第一条 assistant 气泡上，界面显示用。
// 数据源是 model_calls（服务商回的 usage + 实测耗时），纯展示列，不进任何回放与抽取。
ensureColumn("messages", "tokens_per_sec", "tokens_per_sec REAL");

// ── 工具往返的结构化存档 ─────────────────────────
// 这四列让 assistant.tool_calls + tool 结果能按协议原样回放（见 src/chat/tool-history.ts）：
// 模型在上下文里能看到真正的 tool_call 与结果，而不是压缩成一句正文的占位符。
// 载荷（args/result）按轮滚动清理，只留最近 TOOL_STORE_TURNS 轮；call_id 与 name 永久保留，
// 清掉载荷的轮次仍能靠名字拼出「这一轮用过什么」的一行备注。
ensureColumn("messages", "tool_call_id", "tool_call_id TEXT");
ensureColumn("messages", "tool_name", "tool_name TEXT");
ensureColumn("messages", "tool_args", "tool_args TEXT");
ensureColumn("messages", "tool_result", "tool_result TEXT");

// 持久出盒箱的增量列：老库已有 outbound_deliveries 时不用删库。
ensureColumn("outbound_deliveries", "segments", "segments TEXT");
ensureColumn("outbound_deliveries", "source_message_id", "source_message_id TEXT");
ensureColumn("outbound_deliveries", "ignored_at", "ignored_at INTEGER");
// 老数据里用尽次数的记录停在 failed：统一迁成显式死信，概览与列表才有稳定口径。
db.prepare("UPDATE outbound_deliveries SET status = 'dead_letter' WHERE status = 'failed' AND attempts >= max_attempts").run();

// superseded_at：这条消息已不在对话里（还在库里，可以回溯）。
//   NULL  = 仍在对话上下文里
//   有值  = 已从上下文摘除；配合 superseded_kind 决定界面怎么显示
//
// 为什么用标记而不是真删：这是"事件日志只增不改"纪律的落地。
// 用户改了自己说过的话，历史不该消失——但要让它不再进入模型上下文。
// 真删会让"我刚才说的话去哪了"变成一个无法回答的问题。
ensureColumn("messages", "superseded_at", "superseded_at INTEGER");

// superseded_kind：'edit'（被编辑取代）| 'retract'（被撤回）。界面表现不同，必须能区分。
ensureColumn("messages", "superseded_kind", "superseded_kind TEXT");

// 处理单同理：被编辑作废的那些轮次不该出现在状态页的"最近处理单"里，
// 否则用户会看到一堆"已完成"但其实已经不成立的记录。
ensureColumn("turns", "superseded_at", "superseded_at INTEGER");

// 客户端幂等键：离线发件箱断网重发时，同一句话绝不能建出两个处理单。
ensureColumn("turns", "client_id", "client_id TEXT");

// 流式思考草稿：running 期间给 /api/turn 下发累计推理，收尾后仍保留到前端完成草稿交接。
ensureColumn("turns", "reasoning_draft", "reasoning_draft TEXT");

// ── 回复多版本（swipe）──────────────────────────
// 重答不销毁旧回复：重答前把这一轮现有的回复气泡序列化进 turns.variants
// （JSON 数组，index 0 = 最初版本），新回复生成后追加进去，每轮封顶若干条。
// 活跃版本的文本仍写回 messages.text —— recentMessages() 的上下文回放零改动，
// 后续对话自动跟随当前选中的版本。
ensureColumn("turns", "variants", "variants TEXT");
ensureColumn("turns", "variant_index", "variant_index INTEGER NOT NULL DEFAULT 0");
// 气泡上的渲染依据：每轮第一条 assistant 气泡带 variant_index / variant_count，
// 前端靠它显示「◀ 2/3 ▶」切换条。全量变体载荷不下发（与 tool_detail 同一条膨胀纪律）。
ensureColumn("messages", "variant_index", "variant_index INTEGER");
ensureColumn("messages", "variant_count", "variant_count INTEGER NOT NULL DEFAULT 0");
// 每次生成尝试的唯一身份。候选工具卡/半成品只属于当前 attempt；失败、取消与启动清扫
// 都按它精确清理，不能靠 message id 水位猜（进程崩溃后水位已经丢失）。
ensureColumn("messages", "attempt_id", "attempt_id TEXT");
ensureColumn("turns", "active_attempt_id", "active_attempt_id TEXT");
// JSON：kind + 编辑前文本/附件。编辑失败或进程重启时据此原样恢复用户消息。
ensureColumn("turns", "active_attempt_meta", "active_attempt_meta TEXT");
// 存量回复补齐版本元信息：每条回复天生是自己的第 1 版——聊天页常驻「1/1 + 生成入口」，
// 老对话不补的话只有重答过的轮才有切换条。幂等：只碰还是 0 的首气泡行，重跑无副作用。
db.exec(`UPDATE messages SET variant_index = 0, variant_count = 1
  WHERE variant_count = 0 AND role = 'assistant' AND kind = 'chat' AND turn_id IS NOT NULL
    AND id IN (SELECT MIN(id) FROM messages
               WHERE role = 'assistant' AND kind = 'chat' AND turn_id IS NOT NULL
               GROUP BY turn_id)`);

// 联系人头像（dataURL，png/jpg/webp、≤150KB，客户端压到最长边 1280）。存库而非文件：
// 「备份一个文件 = 全部数据」的纪律不因头像破例。
ensureColumn("contacts", "avatar", "avatar TEXT");

// 记忆有效期（借鉴「三重时间」设计）：NULL = 长期有效；
// 有值 = 到期后不再进入召回（界面仍显示但标记"已过期"）。
// 场景：换了的住址、结束了的项目——联系人记住的旧信息不该一直冒出来。
ensureColumn("memory_events", "valid_until", "valid_until INTEGER");
// 记忆可删（P0-2）：墓碑列，旧库补列。
ensureColumn("memory_events", "deleted_at", "deleted_at INTEGER");

// ── 多联系人迁移 ────────────────────────────────
// 每张业务表挂上联系人维度；存量数据全部归属默认联系人 "default"
// （首次启动时由 contacts.ts 把旧的全局角色卡迁移成这个联系人）。
ensureColumn("messages", "contact_id", "contact_id TEXT");
ensureColumn("turns", "contact_id", "contact_id TEXT");
ensureColumn("memory_events", "contact_id", "contact_id TEXT");
ensureColumn("proactive_tasks", "contact_id", "contact_id TEXT");

// 主动消息的目标会话：一条主动消息只说给一个地方听。
// reminder 记下它是在哪个会话立的（群里立的群里兑现）；care 为 NULL 时到点再按最近动静选。
ensureColumn("proactive_tasks", "conversation_id", "conversation_id TEXT");

// 图片附件：JSON 数组（["/media/xxx.jpg", …]），文件本体在 db 同级的 media 目录。
// 绝大多数消息没有附件，保持 NULL 而不是 "[]"——历史行不用动。
ensureColumn("messages", "attachments", "attachments TEXT");
ensureColumn("turns", "attachments", "attachments TEXT");

// 附件语义：kind/mime/duration/transcript/waveform 与 attachments 按 URL 对应。
// attachments 仍保持字符串数组，老客户端与平台通道无需同步改协议；语音气泡靠这里区分。
ensureColumn("messages", "attachment_meta", "attachment_meta TEXT");
ensureColumn("turns", "attachment_meta", "attachment_meta TEXT");

// 联系人绑定的模型配置档 id（NULL/空 = 跟随全局模型）。
// 只存档 id 不拷配置：档改了所有绑定它的联系人立刻跟着变。
ensureColumn("contacts", "model_profile", "model_profile TEXT");
ensureColumn("contacts", "recent_turns", "recent_turns INTEGER NOT NULL DEFAULT 0");
ensureColumn("contacts", "gender", "gender TEXT NOT NULL DEFAULT 'other'");
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_messages_contact ON messages (contact_id, created_at);
   CREATE INDEX IF NOT EXISTS idx_messages_contact_recent ON messages (contact_id, created_at DESC, id DESC);
   CREATE INDEX IF NOT EXISTS idx_memory_contact   ON memory_events (contact_id, created_at);
   -- turns 只增不减，而状态页与聊天页失败横幅每拍都查
   -- 「最近的处理单」（ORDER BY created_at DESC）：没有索引就是每次全表扫 + 排序。
   CREATE INDEX IF NOT EXISTS idx_turns_created    ON turns (created_at);
   CREATE INDEX IF NOT EXISTS idx_turns_contact    ON turns (contact_id, created_at);
   CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_client ON turns (contact_id, client_id) WHERE client_id IS NOT NULL;`,
);

// ── 可插拔陪伴能力（借鉴功能包）───────────────────
// features：每联系人的功能开关 JSON（生活线摘要 / 记忆整理 / 到点提醒 / 关系温度计 /
// 每日主动上限 / 角色作息）。缺省即 FEATURE_DEFAULTS——老库升级零迁移成本。
ensureColumn("contacts", "features", "features TEXT NOT NULL DEFAULT '{}'");
// 生活线摘要与其生成时间：记忆整理任务的产出，界面可手改（派生状态也要用户主权）。
ensureColumn("contacts", "lifeline", "lifeline TEXT NOT NULL DEFAULT ''");
ensureColumn("contacts", "recap", "recap TEXT NOT NULL DEFAULT ''");
ensureColumn("contacts", "recap_upto", "recap_upto INTEGER NOT NULL DEFAULT 0");
ensureColumn("contacts", "lifeline_at", "lifeline_at INTEGER");
// 关系温度计 JSON（stage/warmth/mood）：抽取顺手更新 + 用户可编辑。
ensureColumn("contacts", "bond", "bond TEXT NOT NULL DEFAULT ''");
// 自拍参考图：存 /media 路径而不是 dataURL。头像那份是客户端压过的 ≤150KB 内联 dataURL，
// 而参考图要拿得出细节（实测一张 1024×1024 PNG 0.5~1.2MB），内联进 contacts 会把
// 联系人列表接口的载荷重新撑回去（分页那轮刚把它从 357KB 压到 4KB）。
ensureColumn("contacts", "face_ref", "face_ref TEXT NOT NULL DEFAULT ''");
// 主动任务分类：care = 模型判断该不该说；reminder = schedule_reminder 工具立下的
// 到点提醒——必须说，不吃每日配额（陪伴承诺比"防打扰节奏"更硬）。
ensureColumn("proactive_tasks", "kind", "kind TEXT NOT NULL DEFAULT 'care'");
// 语义召回：embedding 存 Float32Array 的字节（维度由 emb_dim 记，emb_model 记「哪个模型算的」）。
// 不引向量库/原生扩展：单联系人几百~几千条，JS 暴力余弦毫秒级且精确；量级边界与
// 换 sqlite-vec 的迁移路径写在 memory.ts 的 cosineScan。emb_model 用来判废——
// 换 embedding 模型后旧向量维度/分布不可比，必须整体重算。
ensureColumn("memory_events", "embedding", "embedding BLOB");
ensureColumn("memory_events", "emb_model", "emb_model TEXT");
ensureColumn("memory_events", "emb_dim", "emb_dim INTEGER");

// ── 会话隔离 ─────────────────────────────────────
// 群聊上线后，contact_id 已经不够区分上下文：同一联系人的本地聊天、QQ 私聊、
// QQ 群 A/B 必须彼此隔离。存量数据统一迁到 local-<contact_id> 会话。
ensureColumn("messages", "conversation_id", "conversation_id TEXT");
ensureColumn("messages", "sender_id", "sender_id TEXT");
ensureColumn("messages", "sender_name", "sender_name TEXT");
ensureColumn("messages", "source_message_id", "source_message_id TEXT");
ensureColumn("messages", "reply_to_message_id", "reply_to_message_id TEXT");
ensureColumn("messages", "at_bot", "at_bot INTEGER NOT NULL DEFAULT 0");
ensureColumn("messages", "source_meta", "source_meta TEXT");

ensureColumn("turns", "conversation_id", "conversation_id TEXT");
ensureColumn("turns", "trigger_message_id", "trigger_message_id TEXT");
ensureColumn("turns", "trigger_ids", "trigger_ids TEXT");
ensureColumn("turns", "context_start_id", "context_start_id INTEGER");

ensureColumn("memory_events", "scope_kind", "scope_kind TEXT NOT NULL DEFAULT 'global'");
ensureColumn("memory_events", "scope_conversation_id", "scope_conversation_id TEXT");
ensureColumn("memory_events", "subject_id", "subject_id TEXT");
ensureColumn("memory_events", "subject_name", "subject_name TEXT");
ensureColumn("memory_events", "source_message_id", "source_message_id TEXT");
ensureColumn("memory_events", "source_conversation_id", "source_conversation_id TEXT");
ensureColumn("conversations", "summary_upto", "summary_upto INTEGER");
ensureColumn("conversations", "title_source", "title_source TEXT NOT NULL DEFAULT 'auto'");
ensureColumn("conversations", "auto_title", "auto_title TEXT NOT NULL DEFAULT ''");
ensureColumn("conversations", "left_at", "left_at INTEGER");
// 群主动消息开关：对应 QQ 群设置里"机器人主动在群聊内发言"在应用侧的映射。
// 默认 0（关闭），需用户在 QQ 侧先开启权限、再在应用里勾选才生效。
ensureColumn("conversations", "group_proactive", "group_proactive INTEGER NOT NULL DEFAULT 0");
ensureColumn("media_trash", "original_rel_path", "original_rel_path TEXT NOT NULL DEFAULT ''");
// QQ 群消息的响应方式（仅 OneBot 后端有意义）：at=仅 @；at_keyword=@ 或关键词；all=全部消息。
// 官方后端平台只推 @ 事件，这两列对它不起作用；默认 at，避免升级后把没 @ 的群聊全放进来。
ensureColumn("conversations", "trigger_mode", "trigger_mode TEXT NOT NULL DEFAULT 'at'");
// trigger_mode=at_keyword 时的关键词表：原串落库（逗号/顿号/空格分隔），匹配时再切分。
ensureColumn("conversations", "trigger_keywords", "trigger_keywords TEXT NOT NULL DEFAULT ''");

db.exec(
  `CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_id, id);
   CREATE INDEX IF NOT EXISTS idx_messages_conversation_recent ON messages (conversation_id, created_at DESC, id DESC);
   -- 按轮取行是聊天页的高频路径（重答收尾、版本切换、/api/messages?turn=），
   -- 没有这条索引它们全是全表扫：库越大切换越慢，一年下来肉眼可见。
   CREATE INDEX IF NOT EXISTS idx_messages_turn ON messages (turn_id) WHERE turn_id IS NOT NULL;
   CREATE INDEX IF NOT EXISTS idx_turns_conversation ON turns (conversation_id, created_at);
   CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory_events (contact_id, scope_kind, scope_conversation_id, created_at);
   CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_source ON messages (conversation_id, source_message_id)
     WHERE source_message_id IS NOT NULL AND source_message_id <> '';`,
);
