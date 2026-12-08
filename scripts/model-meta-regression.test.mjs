/** 模型列表元数据探测与用户覆盖分层回归。 */
import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";

process.env.DB_PATH = "./data/model-meta-regression.db";
process.env.MEDIA_DIR = "./data/model-meta-regression-media";
process.env.MODEL_MODE = "openai";
for (const suffix of ["", "-wal", "-shm"]) rmSync(`data/model-meta-regression.db${suffix}`, { force: true });
rmSync("data/model-meta-regression-media", { recursive: true, force: true });

const { db } = await import("../src/core/db.ts");
const {
  activateProfile, deleteProfile, listProfiles, modelConfig, reorderProviders, saveProfile,
  settingsSnapshot, updateModel,
} = await import("../src/settings/settings.ts");
const { inputBudget } = await import("../src/chat/agent.ts");
const { parseModelList } = await import("../src/settings/model.ts");

console.log("\n[1] 解析 OpenAI/聚合器扩展字段");
const rich = parseModelList({
  data: [
    {
      id: "provider/model-a",
      display_name: "Model A",
      context_window: 131072,
      context_length: 65536,
      max_output_tokens: 8192,
      reasoning: true,
      pricing: { prompt: "0.000001", completion: "0.000002" },
    },
    { id: "provider/model-b", context_length: 32768 },
    {
      id: "provider/model-c",
      context_length: 1000000,
      top_provider: { context_length: 900000, max_completion_tokens: 524288 },
      supported_parameters: ["tools", "reasoning_effort"],
    },
    { id: "provider/model-a", context_window: 1 },
  ],
});
assert.equal(rich.length, 3, "按 id 去重");
assert.equal(rich[0].name, "Model A");
assert.equal(rich[0].contextWindow, 131072, "context_window 优先于 context_length");
assert.equal(rich[0].maxOutputTokens, 8192);
assert.equal(rich[0].reasoning, true);
assert.equal(rich[0].pricing?.completion, "0.000002");
assert.equal(rich[1].contextWindow, 32768, "只有 context_length 时也能识别");
assert.equal(rich[1].reasoning, undefined, "缺失推理标记不等于明确不支持");
assert.equal(rich[2].contextWindow, 1000000, "顶层窗口优先");
assert.equal(rich[2].maxOutputTokens, 524288, "识别 top_provider 的最大输出");
assert.equal(rich[2].reasoning, true, "supported_parameters 可确认推理能力");

console.log("\n[2] Google models[] 与脏值");
const google = parseModelList({
  models: [
    { name: "models/gemini-test", displayName: "Gemini Test", context_length: 1048576 },
    { name: "models/bad", context_window: -1, max_output_tokens: "nope" },
  ],
});
assert.equal(google[0].id, "gemini-test", "剥离 models/ 前缀");
assert.equal(google[0].name, "Gemini Test");
assert.equal(google[0].contextWindow, 1048576);
assert.equal(google[1].contextWindow, undefined);
assert.equal(google[1].maxOutputTokens, undefined);

console.log("\n[3] 用户上限 > 接口识别窗口 > 32K 兜底");
const catalog = { contextWindow: 131072, maxOutputTokens: 8192, reasoning: true };
updateModel({
  mode: "openai", baseUrl: "https://meta.test/v1", apiKey: "sk-meta", name: "meta-model",
  maxInputTokens: 0, maxOutputTokens: 0, catalog,
});
let budget = inputBudget(modelConfig());
assert.equal(budget.limit, 131072, "手动留空时使用接口窗口");
assert.equal(budget.isFallback, false, "接口窗口不算 32K 估算");
updateModel({ maxInputTokens: 65536 });
budget = inputBudget(modelConfig());
assert.equal(budget.limit, 65536, "手动上限覆盖接口窗口");
assert.equal(modelConfig().catalog?.contextWindow, 131072, "手动上限不挤掉识别值");

console.log("\n[4] 配置档保存/应用保留 catalog 与手动覆盖");
const profile = saveProfile({
  label: "元数据档", mode: "openai", baseUrl: "https://meta-profile.test/v1", apiKey: "sk-profile",
  name: "meta-profile", maxInputTokens: 64000, maxOutputTokens: 4096,
  catalog: { contextWindow: 200000, maxOutputTokens: 16384, reasoning: true, pricing: { completion: "0.000003" } },
});
const stored = listProfiles().find((p) => p.id === profile.id);
assert.equal(stored?.catalog?.contextWindow, 200000);
assert.equal(stored?.maxInputTokens, 64000);
assert.equal(stored?.maxOutputTokens, 4096);
activateProfile(profile.id);
budget = inputBudget(modelConfig());
assert.equal(budget.limit, 64000, "应用档后仍优先用户手动上限");
assert.equal(modelConfig().catalog?.maxOutputTokens, 16384, "最大输出能力只作元数据保留");

console.log("\n[5] 供应商顺序持久化与删档收口");
const orderA = saveProfile({
  label: "顺序甲", mode: "openai", baseUrl: "https://order-a.test/v1", apiKey: "sk-a", name: "model-a",
});
const orderB = saveProfile({
  label: "顺序乙", mode: "openai", baseUrl: "https://order-b.test/v1", apiKey: "sk-b", name: "model-b",
});
reorderProviders(["https://order-b.test/v1", "https://order-a.test/v1"]);
assert.deepEqual(
  settingsSnapshot().providerOrder,
  ["https://order-b.test/v1", "https://order-a.test/v1", "https://meta-profile.test/v1"],
  "拖拽顺序应写入快照，未列出的现存供应商追加在末尾",
);
deleteProfile(orderB.id);
assert.deepEqual(
  settingsSnapshot().providerOrder,
  ["https://order-a.test/v1", "https://meta-profile.test/v1"],
  "删除供应商最后一个模型后顺序表应清掉该地址",
);
deleteProfile(orderA.id);

db.close();
for (const suffix of ["", "-wal", "-shm"]) rmSync(`data/model-meta-regression.db${suffix}`, { force: true });
rmSync("data/model-meta-regression-media", { recursive: true, force: true });
console.log("model-meta-regression: ok");
