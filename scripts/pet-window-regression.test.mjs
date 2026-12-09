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
const mainEntry = readFileSync("frontend/src/main.tsx", "utf8");

// ── 启动召唤：存档位置必须按当前屏幕钳制，口径与 PetView 一致 ──
// 换屏/旧分辨率存下的 x/y 直接下发会让窗口开在屏外：页面还没加载，
// PetView 的自愈 clamp 救不了启动时就在屏外的窗——表现就是「桌宠不显示」。
assert(!mainEntry.includes("window.screen?.availWidth"), "召唤默认位应与 PetView 同用整屏口径，不能用被任务栏截短的 availWidth");
assert(!mainEntry.includes("window.screen?.availHeight"), "召唤默认位不应使用 availHeight");
assert(mainEntry.includes("window.screen?.width"), "召唤默认位应使用整屏宽度");
assert(mainEntry.includes("Math.min(Math.max(12, savedX)"), "存档 X 必须钳进当前屏幕，防止窗口开在屏外不显示");
assert(mainEntry.includes("Math.min(Math.max(12, savedY)"), "存档 Y 必须钳进当前屏幕，防止窗口开在屏外不显示");

// ── 独立窗活动边界：使用整块屏幕，而不是被任务栏缩短的工作区 ──
assert(petView.includes("const screenWidth = window.screen?.width"), "桌宠横向活动范围应覆盖完整屏幕宽度");
assert(petView.includes("const screenHeight = window.screen?.height"), "桌宠纵向活动范围应覆盖完整屏幕高度");
assert(!petView.includes("window.screen?.availWidth"), "右侧任务栏不应缩短桌宠的横向活动范围");
assert(!petView.includes("window.screen?.availHeight"), "底部任务栏不应缩短桌宠的纵向活动范围");
assert(petView.includes("e.screenX - d.startScreenX"), "独立桌宠拖拽应使用屏幕坐标差，不能从异步窗口位置反推指针位置");
assert(petView.includes("e.screenY - d.startScreenY"), "独立桌宠纵向拖拽应使用屏幕坐标差");
assert(!petView.includes("posRef.current.x + e.clientX"), "独立桌宠拖拽不能把窗口位置与窗口内指针坐标相加");
assert(petView.includes("startPetDragging()"), "独立桌宠越过拖动阈值后应交给原生窗口拖动");
assert(petView.includes("finishNativeDrag"), "独立桌宠原生拖动必须有统一收尾路径");
assert(petView.includes("getPetWindowPosition()"), "原生拖动结束必须读取窗口实际位置，而不是相信最后一帧页面坐标");
assert(petView.includes("takePetDragRelease()"), "原生拖动必须轮询全局左键释放信号，覆盖 WebView 收不到 pointerup");
assert(petView.includes("finishNativeDrag(position)"), "原生释放确认应把 Rust 返回的最终坐标传给收尾逻辑");
assert(petView.includes("releasedPosition: { x: number; y: number } | null"), "原生拖动收尾应接收释放时最终坐标");
assert(petView.includes("const applyLocalPos = useCallback"), "原生释放收尾应有只同步页面状态的位置出口");
const finishStart = petView.indexOf("const finishNativeDrag = useCallback");
const finishEnd = petView.indexOf("// Windows 的原生拖动循环", finishStart);
assert(finishStart >= 0 && finishEnd > finishStart, "原生拖动收尾代码块应存在");
assert(!petView.slice(finishStart, finishEnd).includes("applyPos(next)"), "释放后不得再次用逻辑坐标移动原生窗口，避免回到工作区边界");
assert(petView.slice(finishStart, finishEnd).includes("applyLocalPos(next)"), "释放后应只更新页面位置状态并保存最终坐标");
assert(petWindow.includes('"pet_window_start_dragging"'), "pet-window 应暴露原生拖动命令");
assert(petWindow.includes("requestedGeneration"), "原生拖动启动应切换窗口移动代际");
assert(petView.includes("getPetWindowMoveGeneration()"), "桌宠位置移动应携带当前窗口移动代际");
assert(petShell.includes("PET_MOVE_GENERATION"), "Rust 应记录桌宠窗口移动代际");
assert(petShell.includes("generation: Option<u64>"), "Rust 位置命令应接收移动代际");
assert(petShell.includes("value < PET_MOVE_GENERATION.load"), "Rust 应丢弃拖动前迟到的旧位置命令");
assert(petWindow.includes('invoke<[number, number]>("pet_window_position"'), "pet-window 应暴露原生位置读取命令");
assert(petWindow.includes('invoke<unknown>("pet_window_drag_released"'), "pet-window 应暴露原生拖动释放查询命令");
assert(petWindow.includes("旧壳只返回 boolean"), "释放查询应兼容旧壳的 boolean 返回值");
assert(petWindow.includes("position: { x: point[0], y: point[1] }"), "释放查询应解析新壳返回的最终坐标");
assert(petShell.includes("PET_DRAG_RELEASE_POINT"), "原生拖动必须记录释放时的全局鼠标坐标");
assert(petShell.includes("PhysicalPosition::new"), "原生拖动释放必须用物理坐标重新定位窗口，绕过工作区限制");
assert(petShell.includes("cursor_x.saturating_sub(origin.offset_x)"), "原生拖动释放定位必须保留按下时的光标偏移");

// ── 拖动禁止走 Windows 原生模态循环（点击弹回的根因）──
// start_dragging 进入的 WM_NCLBUTTONDOWN 模态循环会把窗口钳在任务栏工作区内：
// 桌宠贴右/下边缘停在任务栏上方之外时，点击的指针抖动越过阈值就会触发拖动、
// 窗口当场被拽回工作区——这就是「拖到边缘后点击偶尔弹回去」。改由光标跟随
// 线程（GetCursorPos + 物理坐标直移，只钳整屏）后全程无工作区钳制，拖动中
// 就能贴着任务栏走，不再有「拖动时被钳住、松手弹到位」的两段式跳变。
assert(
  !petShell.includes("window.start_dragging()"),
  "独立桌宠不得交给 Windows 原生模态拖动：模态循环把窗口钳回工作区，"
    + "贴边停在任务栏上方之外时点击抖动过阈值就会把桌宠拽回去（点击弹回的根因）",
);
assert(
  petShell.includes("spawn_pet_drag_cursor_thread"),
  "独立桌宠拖动应由外壳的光标跟随线程驱动（GetCursorPos 轮询 + 物理坐标直移）",
);
assert(
  petShell.includes("GetAsyncKeyState"),
  "拖动跟随线程必须用 GetAsyncKeyState 兜底左键已抬起：释放早于拖动激活时"
    + "钩子收不到 WM_LBUTTONUP，没有兜底拖动会永久挂着不收尾",
);
assert(
  petShell.includes("PET_DRAG_EPOCH"),
  "拖动跟随线程要按纪元退位：新一轮拖动开始后旧线程不得继续搬窗口",
);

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

// ── 独立窗按 WebView 实际 CSS 视口适配 ──
// Windows 高缩放/旧窗口状态下，Tauri 几何和 WebView CSS 视口可能暂时不同。
// 角色、命中区和气泡须共用受限体型；内嵌桌宠继续使用设置体型。
assert(petView.includes('"--pet-preferred-size": `${settings.size}px`'), "桌宠应把设置体型作为首选体型");
assert(petView.includes('"--pet-height-ratio": String(PET_HEIGHT_RATIO)'), "独立窗缩放应使用桌宠实际高宽比");
assert(petView.includes('inline ? " is-inline" : " is-window"'), "独立桌面窗应使用独立适配样式");
assert(
  !petView.includes("top: Math.max(160, Math.round(settings.size * PET_HEIGHT_RATIO / 2))"),
  "独立窗菜单应相对扩展后的窗口居中，不得用原桌宠体型算菜单位置",
);
// 仓库文件是 CRLF，断言按行做空白归一化，避免换行符差异造成假红/假绿。
const cssLines = petCss.split(/\r?\n/).map((line) => line.trim());
const menuCentered = (() => {
  const at = cssLines.indexOf(".pet-menu {");
  return at >= 0 && cssLines[at + 1] === "position: absolute;"
    && cssLines[at + 2] === "left: 50%;" && cssLines[at + 3] === "top: 50%;";
})();
assert(menuCentered, "独立窗菜单应相对窗口视口居中");

// ── 内嵌菜单：portal 到 body 的层叠档位按全局最高宿主取 ──
// 宿主 .pet-root.is-inline 是 --z-pet(8)，若背板沿用该档，主界面 pop(41)/
// menu(60)/dialog(79) 会盖住菜单——右键「被遮挡/点了没反应」。
{
  const at = cssLines.findIndex((line) => line === ".pet-menu-backdrop.is-inline {");
  assert(at >= 0, "应存在内嵌菜单背板规则");
  const zLine = cssLines.slice(at, at + 6).find((line) => line.startsWith("z-index:")) ?? "";
  assert(
    zLine.includes("var(--z-chat-pop)"),
    "内嵌菜单背板 portal 到 body，须用 --z-chat-pop 全局档盖过主界面弹层/对话框，不能用宿主 --z-pet",
  );
}
assert(
  petCss.includes("--pet-size: min(var(--pet-preferred-size), 100vw, calc(100vh / var(--pet-height-ratio)))"),
  "独立窗体型必须同时按实际视口宽高收缩，不能把角色绘制到 WebView 边界之外",
);
assert(petCss.includes(".pet-root.is-window .pet-stage"), "独立窗动作舞台应按适配后的体型定位");
assert(petCss.includes(".pet-root.is-window .pet-hit"), "独立窗命中区应随适配后的角色收缩");
assert(
  petCss.includes("top: max(0px, calc(var(--pet-box-height) - var(--pet-size) * var(--pet-bubble-bottom) - var(--pet-bubble-height)))"),
  "独立窗气泡必须限制在窗口内，避免短视口裁掉整行文字",
);
const inlineNoScale = (() => {
  const at = cssLines.indexOf(".pet-root.is-inline {");
  return at < 0 || !cssLines[at + 1]?.startsWith("--pet-size: min(");
})();
assert(inlineNoScale, "独立窗缩放不应改变内嵌桌宠体型");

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



