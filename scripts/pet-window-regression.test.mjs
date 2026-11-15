/**
 * 桌宠窗口同步的回归断言（源码级）。
 *
 * 运行：node scripts/pet-window-regression.test.mjs
 *
 * 守的问题：宠物窗页面的体型同步曾是一次性事件驱动——resize 监听里的设置重拉
 * 失败一次（后端抖动）或被菜单守卫吞掉，页面就永远按旧体型渲染、窗口按新尺寸
 * 开着：角色越界被裁、气泡只剩下半截，极易误判成「高分屏适配」问题
 * （窗口几何全是 petAssets 推导的逻辑像素，与分辨率无关）。
 * 这里钉住自愈结构的部件：和解函数（守卫前置 + 同快照对齐 + 防拉库打转 +
 * 位置重钳）、轮询/focus/跨窗推送三路兜底、设置页保存后的推送、气泡防硬切。
 */
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const petView = readFileSync("frontend/src/features/pet/PetView.tsx", "utf8");
const petWindow = readFileSync("frontend/src/lib/pet-window.ts", "utf8");
const petSection = readFileSync("frontend/src/features/settings/PetSection.tsx", "utf8");
const petCss = readFileSync("frontend/src/styles/pet.css", "utf8");

// ── 和解函数：四路信号的唯一汇合点 ──
const reconcileStart = petView.indexOf("const reconcileFromServer = useCallback");
assert(reconcileStart >= 0, "PetView 应有 reconcileFromServer 和解函数");
const reconcileEnd = petView.indexOf("}, [applyPos, inline, pushHitRect]);", reconcileStart);
assert(reconcileEnd > reconcileStart, "reconcileFromServer 应存在且依赖数组保持 [applyPos, inline, pushHitRect]");
const reconcile = petView.slice(reconcileStart, reconcileEnd);

assert(reconcile.includes("settingsApi.fetchSettings()"), "和解必须从服务端拉同一份快照");
assert(
  reconcile.indexOf("gameActiveRef.current") >= 0
    && reconcile.indexOf("gameActiveRef.current") < reconcile.indexOf("fetchSettings()"),
  "菜单/吃白饭/拖拽守卫必须在同步段（fetch 之前）把关：游戏场地靠扩窗腾地方，"
    + "resize 监听把它缩回去就是场地当场坍塌",
);
assert(
  reconcile.includes("window.innerWidth !== pet.size || window.innerHeight !== petHeight"),
  "窗口尺寸没差就不发 set_size：同尺寸 set_size 也会触发 resize 事件，放开就是 250ms 一次的拉库打转",
);
assert(
  reconcile.includes("clampPosition(posRef.current.x, posRef.current.y, pet.size, screenSize())"),
  "和解必须把位置钳回当前屏幕：分辨率切换不产生事件，旧分辨率存的位置会开在屏外",
);
assert(
  reconcile.includes("void hidePetWindow()"),
  "和解要保持关闭语义：设置里关掉桌宠/移进主界面时收窗",
);

// ── 兜底三路：轮询 + focus + 设置页推送（resize 是第四路）──
assert(
  /setInterval\((?:onFocus|reconcile),\s*10_000\)/.test(petView),
  "宠物窗页面必须有 ≤10s 的和解轮询：任何一次性失败（fetch 失败/守卫吞掉）都能自愈",
);
assert(petView.includes('addEventListener("focus"'), "和解要挂窗口 focus 兜底");
assert(petView.includes('listen("xiaomo:pet-settings"'), "宠物窗要监听设置页的跨窗推送");
assert(petView.includes('import("@tauri-apps/api/event")'), "跨窗监听走 tauri event（core:event 在 core:default 授权内）");

// 旧的「吞掉即永久失同步」形态不许回来：resize 防抖回调里直接重拉+改窗的内联实现已删除，
// 守卫注释（ swallow 后无重试 ）也不应残留。
assert(
  !petView.includes("别缩回去"),
  "resize 监听里按 menuOpen 直接吞掉重拉的老实现已删——守卫统一在 reconcileFromServer，吞掉也能被轮询自愈",
);

// ── 设置页保存后推送 ──
assert(
  petWindow.includes('emitTo("pet", "xiaomo:pet-settings"'),
  "pet-window 应提供跨窗推送 notifyPetSettingsChanged（emitTo pet）",
);
assert(
  petSection.includes("notifyPetSettingsChanged()"),
  "设置页保存桌宠设置成功后应调用 notifyPetSettingsChanged 推送宠物窗",
);

// ── 气泡防硬切：长预览收省略号，不在窗口边切半个字形 ──
assert(petCss.includes("text-overflow: ellipsis"), "pet-bubble 应有 text-overflow: ellipsis");
assert(petCss.includes("overflow: hidden"), "pet-bubble 应有 overflow: hidden 配合省略号");

console.log("pet-window-regression: 全部断言通过（桌面宠物窗口同步自愈结构在位）");
