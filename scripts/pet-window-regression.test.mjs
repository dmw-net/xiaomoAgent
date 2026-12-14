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
const petSettingsSrc = readFileSync("src/settings/settings.ts", "utf8");
const petAssetsSrc = readFileSync("frontend/src/features/pet/petAssets.ts", "utf8");

// ── 原版大窗模型：窗口恒定 = 本体 + 四边余量，本体偏移贯穿全链路 ──
// 旧模型窗口紧贴角色、右键菜单临时扩窗+挪窗+反向平移+抑制 resize+退场复原，
// 一条补偿链上每个环节都是失效点（pitfalls 108-113）。原版靠窗口常驻余量让
// 菜单 clamp 进「窗口∩工作区」，右键全程不 resize——「桌宠不变大」的根因。
assert(
  petAssetsSrc.includes("export function petWindowBox(size: number)") && petAssetsSrc.includes("MENU_CAP"),
  "体型→恒定窗口盒的换算须收敛到 petWindowBox，且按菜单所需余量补足",
);
assert(
  petAssetsSrc.includes("export function petHitFractions(size: number)"),
  "命中盒须由 petHitFractions 提供四边占比（大窗下透明余区不参与命中）",
);
assert(
  petAssetsSrc.includes("export function bodyToWindowPos") && petAssetsSrc.includes("export function windowToBodyPos"),
  "本体屏幕位置 ↔ 窗口左上角须有互逆换算，存档语义保持为本体位置",
);
assert(
  petWindow.includes("export async function setPetHit(box: PetHitFractions") && !petWindow.includes("setPetHit(topFrac"),
  "命中上报须传完整四边占比，不能再只传头顶比例（大窗下角色不占满窗口宽）",
);
assert(
  petShell.includes("PET_HIT_BOX") && !petShell.includes("PET_HIT_TOP"),
  "Rust 钩子须按完整命中盒占比判定，不能只按窗口宽×头顶比例",
);
assert(
  petShell.includes("left: f64") && petShell.includes("bottom: f64"),
  "pet_window_set_hit 须接收四边占比参数",
);
assert(
  petSection.includes("petWindowBox(size)") && mainEntry.includes("petWindowBox(size)"),
  "召唤与设置页改体型都须用恒定窗口盒口径",
);
assert(
  !petView.includes("menuWindowBox(") && !petView.includes("setMenuOffset(") && !petView.includes("menuBackRef"),
  " PetView 不得残留扩窗/挪窗/反向平移补偿链——原版模型窗口尺寸恒定",
);
assert(
  petView.includes("bodyToWindowPos(next, size)"),
  "独立窗移动须把本体屏幕位置换算成窗口左上角",
);
// 原生拖动必须按「本体命中盒」钳制，不能按窗口矩形：大窗模型下窗口比本体大且带
// 偏移，按窗口矩形钳会把本体困在窗口余量之间（左右各缩 offsetX）拖不到屏幕边缘。
{
  const clampStart = petShell.indexOf("fn pet_clamped_drag_target");
  const clampEnd = petShell.indexOf("/// 左键释放的最终定位", clampStart);
  assert(clampStart >= 0 && clampEnd > clampStart, "pet_clamped_drag_target 应存在");
  const clampBlock = petShell.slice(clampStart, clampEnd);
  assert(
    clampBlock.includes("PET_HIT_BOX") && clampBlock.includes("hit_l") && clampBlock.includes("hit_r"),
    "原生拖动钳制须按本体命中盒四边占比反推窗口可达范围，允许透明余量挂出屏外",
  );
  assert(
    clampBlock.includes("bounds.x.saturating_sub(hit_l)") && clampBlock.includes("saturating_sub(hit_r)"),
    "窗口左/右可达边界须退掉命中盒偏移，本体才能拖到屏幕边缘",
  );
  assert(
    !clampBlock.includes("bounds_size.width.saturating_sub(window_size.width)"),
    "不得再按窗口矩形钳制——大窗模型下这会让本体被困在屏幕中间的框里",
  );
}

// ── 独立窗松手要接回甩抛物理（撞边界/落地），不能「粘鼠标」原地落位 ──
// 原生拖动期间窗口由外壳逐帧直移，WebView 收不到 pointermove，前端算不出速度：
// 旧实现 finishNativeDrag 只落位存档不进 startFling，独立窗松手就停住、没有
// 内嵌形态那种甩出去撞墙的反馈。现在 Rust 拖动线程采样最近 ~120ms 光标速度，
// 随释放上报；前端接回 startFling。旧壳没有速度时退化为「松手即落位」。
assert(
  petShell.includes("PET_DRAG_SAMPLES") && petShell.includes("pet_drag_velocity_from"),
  "Rust 拖动线程须采样光标并算释放速度",
);
assert(
  petShell.includes("PET_DRAG_RELEASE_VEL") && petShell.includes("samples.push((now, cursor.x, cursor.y))"),
  "释放速度须在拖动线程按时间戳采样（含位置未变的帧，停住再松手不误判高速）",
);
assert(
  petShell.includes("logical_velocity = (vel_phys_x / scale, vel_phys_y / scale)")
    && petShell.includes("Result<(bool, Option<(f64, f64)>, (f64, f64)), String>"),
  "pet_window_drag_released 须把物理 px/s 换算成逻辑 px/s 随释放上报",
);
assert(
  petWindow.includes("velocity: { x: number; y: number } | null") && petWindow.includes("velocity: parsePoint(result[2])"),
  "takePetDragRelease 须解析新壳的第三元速度，并兼容只返回坐标/boolean 的旧壳",
);
const finishDragAt = petView.indexOf("const finishNativeDrag = useCallback((");
const finishDragBlock = finishDragAt >= 0
  ? petView.slice(finishDragAt, petView.indexOf("// Windows 的原生拖动循环", finishDragAt))
  : "";
assert(
  finishDragBlock.includes("if (velocity)") && finishDragBlock.includes("startFling(velocity.x, velocity.y)"),
  "原生拖动收尾须把上报速度接回 startFling——否则独立窗松手粘鼠标、无撞边界反馈",
);
// 贴边松手不能被反弹弹离：抵着边缘/墙角松手时，朝墙的速度分量必须在 startFling 入口归零，
// 否则一点速度走碰撞反弹就把宠物从边缘弹开，表现为「笔记本尺寸下贴不到右边和下边」。
{
  const flingAt = petView.indexOf("const startFling = (vx: number, vy: number)");
  const flingBlock = flingAt >= 0 ? petView.slice(flingAt, petView.indexOf("const stopNativeDragPoll", flingAt)) : "";
  assert(
    flingBlock.includes("if (at.x >= maxX - 1 && ivx > 0) ivx = 0") && flingBlock.includes("if (at.y >= maxY - 1 && ivy > 0) ivy = 0"),
    "贴右/下边缘松手须把朝墙速度归零，宠物才能贴边停住而不是被弹离",
  );
  assert(
    flingBlock.includes("if (Math.abs(cvx) < FLING_REST_NORMAL) cvx = 0")
      && flingBlock.includes("if (landingImpact < FLING_REST_NORMAL) cvy = 0"),
    "撞墙/落地法向速度低于阈值须归零贴住（原版 resolveContact），不能每帧按恢复系数反弹导致贴边抖动",
  );
  assert(
    flingBlock.includes("edges.every(") && flingBlock.includes("FLING_REST_TANGENT"),
    "甩抛落定须按接触面法向/切向判静止（原版 isRestingOnContacts），不能只看 y 贴底",
  );
  assert(
    flingBlock.includes("landingImpact = Math.abs(cvy) - FLING_GRAVITY * dt"),
    "落地冲击速度须扣掉本帧重力增量，否则单步积分下贴地每帧都被误判成高速反弹",
  );
}
assert(
  (petView.match(/finishNativeDrag\(position, velocity\)/g) || []).length >= 3,
  "所有释放查询点（pointerup/pointercancel/轮询）都要把速度传给收尾",
);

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
assert(petView.includes("finishNativeDrag(position, velocity)"), "原生释放确认应把 Rust 返回的最终坐标与甩抛速度传给收尾逻辑");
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
assert(petWindow.includes("function parsePoint") && petWindow.includes("position: parsePoint(result[1])"), "释放查询应解析新壳返回的最终坐标");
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
  reconcile.includes("window.innerWidth !== box.w || window.innerHeight !== box.h"),
  "窗口尺寸没差就不发 set_size：同尺寸 set_size 也会触发 resize 事件，放开就是 250ms 一次的拉库打转；尺寸口径用原版大窗盒",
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
  "独立窗菜单应按宠物锚点算落点，不得用写死的窗口中心位置",
);
// 仓库文件是 CRLF，断言按行做空白归一化，避免换行符差异造成假红/假绿。
const cssLines = petCss.split(/\r?\n/).map((line) => line.trim());
const menuNotCentered = (() => {
  const at = cssLines.indexOf(".pet-menu {");
  return at >= 0 && cssLines.slice(at, at + 8).every((line) => line !== "left: 50%;" && line !== "top: 50%;");
})();
assert(menuNotCentered, "独立窗菜单不得写死窗口中心（贴右边缘时会「跳到中间」），落点须由 PetView 量测内联给出");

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
  petCss.includes("top: calc(var(--pet-offset-y) + max(0px, calc(var(--pet-box-height) - var(--pet-size) * var(--pet-bubble-bottom) - var(--pet-bubble-height))))"),
  "独立窗气泡须按本体偏移定位并限制在窗口内，避免短视口裁掉整行文字",
);
assert(
  petCss.includes("left: calc(var(--pet-offset-x) + var(--pet-size) / 2)"),
  "独立窗气泡横向须跟本体偏移，不能贴窗口原点",
);
assert(
  petCss.includes("inset: var(--pet-offset-y) auto auto var(--pet-offset-x)"),
  "独立窗动作舞台须锚在本体偏移处（原版大窗模型），不能贴窗口原点",
);
assert(
  petCss.includes(".pet-root.is-window .pet-hit") && petCss.includes("top: calc(var(--pet-offset-y) + var(--pet-size) * var(--pet-char-top))"),
  "独立窗命中层须跟本体偏移，透明余区不该挡点击",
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

// ── 右键菜单开/关绝不改窗口尺寸（原版大窗模型的核心不变量）──
// 旧实现右键扩窗、关菜单缩窗，用户看到「桌宠变大」；原版靠常驻余量让菜单
// clamp 进窗口，窗口全程恒定。这里钉住：onContextMenu 与退场 effect 都不含
// resizePetWindow / movePetWindow，尺寸变化只由体型和解/召唤那条链负责。
{
  const ctxStart = petView.indexOf("const onContextMenu = ");
  const ctxEnd = petView.indexOf("const onKeyDown", ctxStart);
  assert(ctxStart >= 0 && ctxEnd > ctxStart, "onContextMenu 应存在");
  const ctxBlock = petView.slice(ctxStart, ctxEnd);
  assert(
    !ctxBlock.includes("resizePetWindow(") && !ctxBlock.includes("movePetWindow("),
    "右键开菜单不得扩窗/挪窗——这是「右键桌宠变大」的根因，原版模型下窗口尺寸恒定",
  );
  assert(ctxBlock.includes("cancelFling()"), "开菜单前仍要停住甩抛，避免宠物滑走与静态菜单错位");
  const restoreStart = petView.indexOf("// 菜单退场播完再交还 hit");
  const restoreEnd = petView.indexOf("// Esc 只由最上层菜单消费", restoreStart);
  assert(restoreStart >= 0 && restoreEnd > restoreStart, "菜单退场交还 hit 的 effect 应存在");
  const restoreBlock = petView.slice(restoreStart, restoreEnd);
  assert(
    !restoreBlock.includes("resizePetWindow(") && !restoreBlock.includes("movePetWindow("),
    "关菜单不得缩窗/挪窗；窗口尺寸恒定，退场只交还命中区",
  );
}

// ── 右键菜单适配：飞出面板、扩窗几何、退场与键盘 ──
// 独立窗的「动作」子菜单曾因 !inline 早退成为死代码（点了没反应）；扩窗写死
// 270/240 既装不下飞出面板，贴边时窗口伸出屏幕还会被 OS 裁掉。钉住修正后的结构。
{
  const flyoutStart = petView.indexOf("两级飞出面板定位");
  const flyoutEnd = petView.indexOf("非循环动画播完的接续", flyoutStart);
  assert(flyoutStart >= 0 && flyoutEnd > flyoutStart, "飞出面板定位 effect 应存在");
  const flyoutBlock = petView.slice(flyoutStart, flyoutEnd);
  assert(
    !flyoutBlock.includes("!animOpen || !inline"),
    "飞出面板定位不得对独立窗早退：独立窗「动作」点了没反应就是这句话造成的",
  );
  assert(
    flyoutBlock.includes("FLYOUT_W") && flyoutBlock.includes("FLYOUT_H"),
    "飞出面板落点必须钳进窗口视口",
  );

  const ctxStart = petView.indexOf("const onContextMenu = ");
  const ctxEnd = petView.indexOf("const onKeyDown", ctxStart);
  const ctxBlock = petView.slice(ctxStart, ctxEnd);
  assert(ctxBlock.includes("cancelFling()"), "开菜单前必须停住甩抛，否则宠物滑走与菜单错位");
  assert(
    !ctxBlock.includes("resizePetWindow(") && !ctxBlock.includes("movePetWindow("),
    "原版大窗模型下开菜单不得改窗口尺寸/位置",
  );

  assert(petView.includes('useExitVisible(menuOpen, "petMenuOut")'), "菜单退场须走 useExitVisible");
  assert(petView.includes("menuExit.visible && (inline ?"), "菜单须按退场状态挂载，淡出播完才卸载");
  assert(petView.includes("onAnimationEnd={menuExit.onAnimationEnd}"), "退场动画结束须提前收场");
  assert(petView.includes('aria-haspopup="menu"'), "「动作」项须声明 aria-haspopup");
  assert(petView.includes('e.key === "Escape"'), "Esc 须能关闭菜单");
  assert(petView.includes("hitRef.current?.focus()"), "关闭菜单后焦点须归还桌宠命中层");
  assert(
    petView.includes("document.body,") && petView.includes("const flyout = animOpen ? ("),
    "飞出面板须 portal 到 body，避开 .pet-root 的 transform 包含块",
  );
  assert(
    petView.includes("animFlyoutPos") && petView.includes("catFlyoutRef") && petView.includes("animFlyoutRef"),
    "动作菜单须是 dsh-pet 式两级飞出：分类面板 + 动画名面板各自独立定位",
  );
  assert(
    petView.includes("const p = parent.getBoundingClientRect()") && petView.includes("left = p.left - 4 - FLYOUT_W"),
    "二级面板须以父面板为基准翻转，右侧不足翻左侧（以触发项翻转会盖回父面板）",
  );
  assert(
    petView.includes("onMouseEnter={() => setAnimCatOpen(cat.label)}"),
    "分类项须 hover 展开二级动画面板（原版交互）",
  );
  assert(
    petView.includes("const leafEnter") && petView.includes("onMouseEnter={leafEnter}"),
    "叶子项 hover 须收起已展开的二级面板链（原版交互）",
  );
  assert(
    !petView.includes("className=\"pet-menu-sub2\""),
    "不得再用手风琴式的向下展开动画名列表（pet-menu-sub2），已改为平铺飞出",
  );
  assert(
    petView.includes("vis.y1 - 8 - h") && (petView.match(/getBoundingClientRect\(\)\.height/g) || []).length >= 2,
    "长列表飞出面板须在渲染后量测真实高度并把 top 钳进视口——写死 FLYOUT_H 会让长列表底部出界",
  );
  assert(
    petCss.includes("max-height: calc(100vh - 16px)") && petCss.includes("overflow-y: auto"),
    "飞出面板须限高并可滚动，动画池扩充到几十项时仍可滚到底",
  );
  const flyoutCss = petCss.slice(petCss.indexOf(".pet-menu.pet-menu-flyout {"), petCss.indexOf("}", petCss.indexOf(".pet-menu.pet-menu-flyout {")));
  assert(
    flyoutCss.includes("z-index: var(--z-switcher)"),
    "飞出面板 z-index 须高于内嵌背板的 --z-chat-pop(90)：同档会被透明背板盖住，点分类项穿透触发 closeMenu 整个消失",
  );
  assert(petCss.includes("petMenuOut"), "须有菜单退场动画关键帧");
  assert(petCss.includes("[data-closing]"), "退场帧须由 data-closing 驱动");
  assert(
    !petView.includes("独立窗口=菜单内手风琴") && !petView.includes("飞出式子菜单会被窗沿裁掉"),
    "注释口径须与实现一致：两种形态都用 portal 到 body 的飞出面板，不得再写独立窗走手风琴",
  );
  assert(
    petView.includes("setMenuPos") && petView.includes("useLayoutEffect"),
    "菜单须量测实际 rect 并把落点钳进容器——贴边时菜单不能被裁",
  );
  assert(
    petView.includes("menuPos?.left ??") && petView.includes("menuPos?.top ??"),
    "主菜单渲染须使用量测后的落点（左上角），量测前兜底贴宠物右侧",
  );
  // dsh-pet 同款贴边落点：右侧不足翻左侧，主菜单和飞出面板都不能写死容器中心。
  assert(
    petView.includes("if (left + rect.width > vis.x1 - pad)") && petView.includes("const flipped = petLeft - rect.width - gap"),
    "主菜单右侧空间不足须翻到宠物左侧，不能停在窗口中心",
  );
  assert(
    petView.includes("function windowVisibleRect") && petView.includes("windowVisibleRect(pos, settings.size)"),
    "独立窗菜单须 clamp 到「窗口 ∩ 屏幕」可见区——贴边时窗口左上角在屏外，只 clamp 进窗口会被 OS 裁",
  );
  // 菜单限高必须按可见区（clamp.h - 16，对齐 dsh-pet mount.ts），不能按窗口高度：
  // 大窗模型贴屏幕底边时窗口下半在屏外，CSS max-height:100%（窗口高）会让菜单撑满、
  // 底部项被 OS 裁掉（「回到右下角/退出桌宠」看不见）。限高后超出的项在菜单内滚动。
  assert(
    petView.includes("const menuMaxH = Math.max(120, Math.round(layoutVis.y1 - layoutVis.y0) - 16)"),
    "菜单限高须按「窗口∩屏幕」可见区高度−16，不能用窗口高度",
  );
  assert(
    (petView.match(/maxHeight: menuMaxH/g) || []).length >= 3,
    "主菜单 + 两级飞出面板都要按可见区限高，贴边时底部项可滚动而非被裁",
  );
  assert(
    petView.includes("const petLeft = inline ? pos.x : box.offsetX"),
    "独立窗菜单锚点须取本体在恒定窗口内的固定偏移（原版模型），窗口不挪动",
  );
}

// ── 菜单软关闭：整体离开 200ms 关、期间重进取消（dsh-pet mount.ts 同款）──
{
  assert(
    petView.includes("menuLeaveTimerRef") && petView.includes("window.setTimeout(() =>"),
    "须有共用 leaveTimer：主菜单 + 两级 portal 飞出面板不在同一 DOM 容器，只能靠 ref 共享定时器",
  );
  assert(
    (petView.match(/}, 200\);/g) || []).length >= 1 && petView.includes("menuLeave"),
    "整体离开须经 200ms 软定时才关，给面板间缝隙容错",
  );
  assert(
    petView.includes("const menuEnter = useCallback") && petView.includes("menuEnter} onMouseLeave={menuLeave}"),
    "每个面板都要挂 enter 取消 / leave 起定时；缺一个就会出现「从主菜单移到飞出面板被误关」",
  );
  assert(
    petView.includes("if (menuLeaveTimerRef.current !== null)") && petView.includes("window.clearTimeout(menuLeaveTimerRef.current)"),
    "closeMenu 必须撤掉软定时，避免退场后又触发一次关闭",
  );
  assert(
    petView.includes("menuEverEnteredRef") && petView.includes("if (!menuEverEnteredRef.current) return;"),
    "必须等鼠标真的进入过菜单树，离开才关：菜单弹在宠物旁边、开局鼠标在菜单外，没这道闸时右键后动一下鼠标就会被误关并复原窗口",
  );
  // 两种形态的主菜单/飞出面板都 portal 到 body，统一在窗口视口坐标里定位。
  assert(
    petView.includes('pet-menu-backdrop is-window') && (petView.match(/createPortal\(/g) || []).length >= 3,
    "独立窗主菜单背板必须 portal 到 body（第三处 createPortal），与飞出面板同处窗口视口坐标",
  );
  assert(
    petCss.includes(".pet-menu-backdrop.is-window") && petCss.includes("position: fixed"),
    "portal 出去的独立窗背板须 fixed 铺满窗口视口，与飞出面板同一坐标系",
  );
}

// ── 自动走位开关：独立控制随机走动，不影响其他随机动作与拖拽 ──
{
  assert(petSettingsSrc.includes("autoWalk: boolean"), "后端 PetSettings 须有 autoWalk 字段");
  assert(petSettingsSrc.includes("autoWalk: true"), "自动走位默认开启，保持升级前行为");
  assert(
    petSettingsSrc.includes('typeof raw.autoWalk === "boolean" ? raw.autoWalk : base.autoWalk'),
    "sanitize 须保留 autoWalk 布尔值并给旧存档回落默认值",
  );
  assert(
    petView.includes("settings.autoWalk !== false") && petView.includes("canWalk && roll < 0.36"),
    "随机动作池须以 autoWalk 守卫走位分支（默认开、关掉不走位）",
  );
  assert(
    petView.includes("else if (roll >= 0.36 && roll < 0.66) startWork()"),
    "关掉自动走位后，工作/玩耍/说话仍要在随机池里",
  );
  assert(
    petSection.includes("autoWalk") && petSection.includes("save({ autoWalk: next })"),
    "设置页须有独立的自动走位开关并能保存",
  );
}

console.log("pet-window-regression: 全部断言通过（桌面宠物窗口同步自愈结构在位）");



