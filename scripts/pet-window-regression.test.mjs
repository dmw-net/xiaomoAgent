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
const petShell = readFileSync("src-tauri/src/lib.rs", "utf8");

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

// ── 壳层 show 复用旧窗路径必须无条件 nudge ──
// hide→show 后 WebView2 合成错位（角色被裁边、像「显示不全」），而 set_size/set_position
// 在值没变时是 no-op——没有真实 WM_SIZE 就逼不出重合成，页面侧感知不到也救不了。
{
  const reuseStart = petShell.indexOf("透明窗在 show/hide 循环后偶发内容停止重合成");
  assert(reuseStart >= 0, "pet_window_show 复用旧窗路径应保留逼帧注释锚点");
  const reuseEnd = petShell.indexOf("return Ok(());", reuseStart);
  const reuseBlock = petShell.slice(reuseStart, reuseEnd);
  assert(
    reuseBlock.includes("width + 1.0") && reuseBlock.includes("LogicalSize::new(width, height)"),
    "show 复用旧窗路径必须先 set_size(+1) 再回目标值制造两次真实 WM_SIZE——"
      + "值没变的 set_size 是 no-op，hide→show 后合成错位逼不回来",
  );
  // about:blank 卡死态（WebView2 控制器初始化偶发失败，navigate 静默失败）必须
  // 销毁重建，而不是在救不回的窗上反复 navigate；新窗路径要有启动看门狗。
  // 页面死活的判定不能用 window.url()——它返回请求 URL 而非真实文档 URL，
  // 卡死在 about:blank 时照样报 http 地址，兜底逻辑据此判定「已加载」全部空转；
  // 必须由页面挂载后上报就绪信号（pet_page_loaded）。
  assert(
    petShell.includes("fn create_pet_window") && petShell.includes("fn recreate_pet_window"),
    "桌宠窗创建应收敛到 create_pet_window / recreate_pet_window（复用与看门狗重建共用一条路径）",
  );
  assert(
    petShell.includes("PET_PAGE_READY_MS") && petShell.includes("pet_page_loaded"),
    "页面死活判定必须走页面就绪信号（PET_PAGE_READY_MS + pet_page_loaded 命令），不得用 window.url()",
  );
  assert(
    petShell.includes("fn pet_page_ready_ms") && petShell.includes("fn mark_pet_page_ready"),
    "就绪信号的读写应收敛到 pet_page_ready_ms / mark_pet_page_ready",
  );
  assert(
    petShell.includes("15s 未收到页面就绪信号，销毁重建一次"),
    "启动召唤必须有看门狗：15s 未收到页面就绪信号就销毁重建一次——否则桌宠永久空白=「消失」",
  );
  assert(
    petShell.includes("if !page_ready"),
    "show 复用旧窗的页面死活判定应基于就绪信号（if !page_ready）",
  );
  const petAppSource = readFileSync("frontend/src/features/pet/PetApp.tsx", "utf8");
  assert(
    petAppSource.includes("notifyPetPageLoaded()"),
    "宠物窗页面挂载后必须上报就绪信号（PetApp → notifyPetPageLoaded）",
  );
}

// ── 壳层自定义命令必须进 Tauri 权限表 ──
// 实测：只加 invoke_handler 不加 capability，页面 invoke 直接被 ACL 挡成
// 「Command not found」——调用侧只会看到失败，壳层看门狗/兜底导航收不到任何
// 报错提示，表现为「信号永远为 0、窗口被反复重建、页面被每秒重载」。
// 这里按 invoke_handler 清单自动推导 allow-* 权限名，要求桌宠相关 capability
// 全部覆盖；新增桌宠命令时漏配会直接测试失败。
const petCapabilities = ["src-tauri/capabilities/pet-window.json", "src-tauri/capabilities/webview-remote.json"].map(
  (file) => JSON.parse(readFileSync(file, "utf8")),
);
const handlerBlock = petShell.slice(
  petShell.indexOf("invoke_handler(tauri::generate_handler!["),
  petShell.indexOf("])", petShell.indexOf("invoke_handler(tauri::generate_handler![")),
);
const commands = [...handlerBlock.matchAll(/^\s*([a-z0-9_]+),?\s*$/gm)].map((m) => m[1]);
assert(commands.length >= 7, "应从 invoke_handler 解析出桌宠命令清单");
for (const command of commands) {
  const permission = `allow-${command.replace(/_/g, "-")}`;
  // 两道闸：autogenerated 权限定义（identifier + commands.allow）与 capability 引用。
  // 只加 invoke_handler / 只加 capability 都会在另一头被挡：前者 build 期报
  // 「Permission xxx not found」，后者运行期报「Command not found」。
  const permFile = `src-tauri/permissions/autogenerated/${command}.toml`;
  assert(
    readFileSync(permFile, "utf8").includes(`identifier = "${permission}"`),
    `命令 ${command} 缺少权限定义 ${permFile}#${permission}（tauri 权限文件未生成/未入库）`,
  );
  assert(
    readFileSync(permFile, "utf8").includes(`commands.allow = ["${command}"]`),
    `${permFile} 必须把 ${command} 放进 commands.allow`,
  );
  assert(
    petCapabilities.some((cap) => cap.permissions.includes(permission)),
    `命令 ${command} 没有被任何桌宠 capability 引用（${permission}）——`
      + "Tauri v2 里 app 命令也要显式授权，否则页面 invoke 报 Command not found",
  );
}

// ── 吃白饭进行中，右键菜单开/关都不许改窗口尺寸 ──
// 游戏场靠扩窗存在；菜单扩窗（比游戏场小）或关菜单复原都会当场把游戏场裁掉——
// 计分牌（bg-elevated 白底 + accent-ink 大号数字）只剩底部一截戳进窗口顶，
// 看起来像「显示不全」，游戏还在隐身运行，点击反应也被收场逻辑吞掉。
{
  const ctxStart = petView.indexOf("const onContextMenu = ");
  const ctxEnd = petView.indexOf("const onKeyDown", ctxStart);
  assert(ctxStart >= 0 && ctxEnd > ctxStart, "onContextMenu 应存在");
  const ctxBlock = petView.slice(ctxStart, ctxEnd);
  assert(
    ctxBlock.includes("!gameActiveRef.current"),
    "右键菜单扩窗前必须跳过吃白饭游戏态——游戏场尺寸更大，改尺寸=当场裁掉计分牌与游戏场",
  );
  const closeStart = petView.indexOf("const closeMenu = ");
  const closeEnd = petView.indexOf("return (", closeStart);
  assert(closeStart >= 0 && closeEnd > closeStart, "closeMenu 应存在");
  const closeBlock = petView.slice(closeStart, closeEnd);
  assert(
    closeBlock.includes("!gameActiveRef.current"),
    "关菜单复原尺寸必须跳过吃白饭游戏态——复原交给 haltGame 的收场路径",
  );
}

console.log("pet-window-regression: 全部断言通过（桌面宠物窗口同步自愈结构在位）");



