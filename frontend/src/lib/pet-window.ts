// 桌宠透明窗口的外壳控制：只在 Tauri 桌面外壳里可用；浏览器 dev 下静默返回 false。
// 这里只调自定义命令，不直接碰 @tauri-apps/api/window——窗口的创建/移动/尺寸都在 Rust 侧收口，
// 避免给远程 origin 开一组 core:window 权限。

import { invoke } from "@tauri-apps/api/core";

// A drag advances the movement generation so delayed IPC moves from before that
// drag cannot overwrite its final native position.
let petMoveGeneration = Date.now();

export const isPetRuntime = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export type PetWindowOptions = {
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
  alwaysOnTop: boolean;
};

export type PetWindowShowResult = { ok: boolean; error?: string };

function invokeErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 显示桌宠窗口。失败要带原因回来：设置页的提示按原因给指引，
 * 「权限不足？」这种瞎猜文案不如把 IPC 的真实报错亮出来。
 */
export async function showPetWindow(opts: PetWindowOptions): Promise<PetWindowShowResult> {
  if (!isPetRuntime()) return { ok: false, error: "not-tauri" };
  try {
    await invoke("pet_window_show", {
      url: opts.url,
      x: opts.x,
      y: opts.y,
      width: opts.width,
      height: opts.height,
      alwaysOnTop: opts.alwaysOnTop,
    });
    return { ok: true };
  } catch (error) {
    const text = invokeErrorText(error);
    console.warn("[pet] 显示桌宠窗口失败", error);
    return { ok: false, error: text };
  }
}

/** 把召唤失败翻译成人话：浏览器环境、旧壳缺命令（要换仓库壳或重新出包）、其它 IPC 错误。 */
export function describePetShowFailure(error?: string): string {
  if (error === undefined) return "桌宠窗口没有打开。";
  if (error === "not-tauri") return "当前不是桌面端，浏览器里没有桌宠窗口。";
  if (error.includes("pet_window_show") || /not found|不存在|未注册|unknown/i.test(error)) {
    return `桌宠窗口没有打开：${error}。当前桌面壳里没有桌宠命令——多半是旧版安装壳：请完全退出小茉，改用仓库的 npm run desktop 启动桌面壳，或重新出包安装。`;
  }
  return `桌宠窗口没有打开：${error}`;
}

/**
 * 宠物窗页面挂载完成信号：壳层的兜底导航与看门狗靠它判断「页面真的加载了」。
 * window.url() 返回的是请求 URL 而非真实文档 URL，壳层无法自己分辨页面是否
 * 卡死在 about:blank——必须由页面显式上报。失败静默：壳层超时后自行重建。
 */
export async function notifyPetPageLoaded(): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    await invoke("pet_page_loaded");
    return true;
  } catch (error) {
    console.warn("[pet] 上报页面就绪信号失败", error);
    return false;
  }
}

export async function hidePetWindow(): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    await invoke("pet_window_hide");
    return true;
  } catch (error) {
    console.warn("[pet] 隐藏桌宠窗口失败", error);
    return false;
  }
}

export async function movePetWindow(x: number, y: number, generation?: number): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    await invoke("pet_window_move", generation === undefined ? { x, y } : { x, y, generation });
    return true;
  } catch {
    return false;
  }
}

export function getPetWindowMoveGeneration(): number {
  return petMoveGeneration;
}

/** 交给操作系统拖动无边框桌宠窗口，鼠标离开 WebView 后仍能继续跟手。 */
export async function startPetDragging(): Promise<boolean> {
  if (!isPetRuntime()) return false;
  const requestedGeneration = petMoveGeneration + 1;
  try {
    const generation = await invoke<number | null>("pet_window_start_dragging", {
      generation: requestedGeneration,
    });
    petMoveGeneration = typeof generation === "number" ? generation : requestedGeneration;
    return true;
  } catch {
    return false;
  }
}

/** 读取原生窗口最终位置，返回与设置相同的逻辑像素坐标。 */
export async function getPetWindowPosition(): Promise<{ x: number; y: number } | null> {
  if (!isPetRuntime()) return null;
  try {
    const [x, y] = await invoke<[number, number]>("pet_window_position");
    return { x, y };
  } catch {
    return null;
  }
}

/**
 * 桌面几何口径（逻辑像素）：
 * - `scale` 是 Tauri 逻辑像素换算比（物理 / 逻辑，Windows 显示缩放，如 1.75）；
 * - `screenWidth/screenHeight` 是所在显示器的逻辑尺寸，与设置里的 x/y、LogicalPosition 同空间。
 *
 * 页面里 `window.screen.width/height` 是 Chromium 的 CSS 像素（物理 / devicePixelRatio），
 * 本机 devicePixelRatio≈1.995 而窗口缩放是 1.75：两者差 14%。把 CSS 屏幕当逻辑屏幕用，
 * 桌宠会被卡在离右下角还差一截的地方，拖到角上松手又被前端 clamp 弹回；CSS 尺寸直接
 * 套进 Tauri 逻辑几何还会让角色画得比命中盒大 14%，贴边时被屏幕裁掉。几何统一走这里。
 */
export type PetDesktopMetrics = {
  scale: number;
  screenWidth: number;
  screenHeight: number;
};

let cachedDesktopMetrics: PetDesktopMetrics | null = null;

/** 旧壳没有 pet_desktop_metrics：退回旧口径（CSS 像素当逻辑像素），保持老行为。 */
function fallbackDesktopMetrics(): PetDesktopMetrics {
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  const width = (typeof window !== "undefined" && (window.screen?.width || window.innerWidth)) || 1920;
  const height = (typeof window !== "undefined" && (window.screen?.height || window.innerHeight)) || 1080;
  return { scale: dpr, screenWidth: width, screenHeight: height };
}

/** 拉取并缓存原生桌面几何；轮询/和解/focus 时刷新（换屏、改缩放比例都能跟上）。 */
export async function refreshPetDesktopMetrics(): Promise<PetDesktopMetrics> {
  if (isPetRuntime()) {
    try {
      const raw = await invoke<Partial<PetDesktopMetrics>>("pet_desktop_metrics");
      const scale = Number(raw?.scale);
      const screenWidth = Number(raw?.screenWidth);
      const screenHeight = Number(raw?.screenHeight);
      if (
        Number.isFinite(scale) && scale > 0
        && Number.isFinite(screenWidth) && screenWidth > 0
        && Number.isFinite(screenHeight) && screenHeight > 0
      ) {
        cachedDesktopMetrics = { scale, screenWidth, screenHeight };
      }
    } catch {
      // 旧壳/浏览器：沿用上次结果或旧口径。
    }
  }
  return cachedDesktopMetrics ?? fallbackDesktopMetrics();
}

/** 同步读取已缓存的桌面几何（拖拽收尾/甩抛等同步路径用）；未拉取过时给旧口径兜底。 */
export function petDesktopMetrics(): PetDesktopMetrics {
  return cachedDesktopMetrics ?? fallbackDesktopMetrics();
}

export type PetDragRelease = {
  released: boolean;
  /** Rust 已按释放时全局光标和按下偏移算出的最终逻辑坐标；旧壳返回 null。 */
  position: { x: number; y: number } | null;
  /** 释放瞬间的甩抛初速度（逻辑 px/s），由 Rust 拖动线程采样；旧壳返回 null。 */
  velocity: { x: number; y: number } | null;
};

/** 把 [x, y] 数组解析成有限数坐标，形状不对返回 null。 */
function parsePoint(value: unknown): { x: number; y: number } | null {
  if (
    Array.isArray(value)
    && value.length >= 2
    && typeof value[0] === "number"
    && Number.isFinite(value[0])
    && typeof value[1] === "number"
    && Number.isFinite(value[1])
  ) {
    return { x: value[0], y: value[1] };
  }
  return null;
}

/** 查询全局钩子记录的左键释放，覆盖原生拖动吞掉 WebView pointerup 的情况。 */
export async function takePetDragRelease(): Promise<PetDragRelease> {
  const empty: PetDragRelease = { released: false, position: null, velocity: null };
  if (!isPetRuntime()) return empty;
  try {
    const result = await invoke<unknown>("pet_window_drag_released");
    // 最新壳返回 [released, [x, y] | null, [vx, vy]]；上一版壳返回 [released, [x, y] | null]；
    // 最早旧壳只返回 boolean。逐级兼容，缺速度时前端退化为「松手即落位」。
    if (typeof result === "boolean") return { released: result, position: null, velocity: null };
    if (!Array.isArray(result) || typeof result[0] !== "boolean") return empty;
    return {
      released: result[0],
      position: parsePoint(result[1]),
      velocity: parsePoint(result[2]),
    };
  } catch {
    return empty;
  }
}

export async function resizePetWindow(width: number, height: number): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    await invoke("pet_window_resize", { width, height });
    return true;
  } catch {
    return false;
  }
}

export async function setPetAlwaysOnTop(alwaysOnTop: boolean): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    await invoke("pet_window_set_always_on_top", { alwaysOnTop });
    return true;
  } catch {
    return false;
  }
}

export type PetHitFractions = { left: number; top: number; right: number; bottom: number };

/**
 * 上报「本体命中盒在窗口内的四边占比」+ 是否交互中（拖拽）。
 * 原版大窗模型下窗口比角色大、角色还带偏移，钩子必须按完整盒判定（不能只按
 * 头顶线 + 整窗宽）。占比无量纲，主进程 × 窗口物理矩形现场算，跨进程不传绝对
 * 像素（DPI 同源，见 lib.rs）。失败静默——钩子没起来只是少一层穿透优化。
 */
export async function setPetHit(box: PetHitFractions, active: boolean): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    await invoke("pet_window_set_hit", {
      left: box.left,
      top: box.top,
      right: box.right,
      bottom: box.bottom,
      active,
    });
    return true;
  } catch {
    return false;
  }
}


export async function showMainWindow(): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    await invoke("pet_window_show_main");
    return true;
  } catch (error) {
    console.warn("[pet] 显示主界面失败", error);
    return false;
  }
}

/**
 * 设置页保存桌宠设置后的跨窗推送（emitTo 宠物窗）：宠物窗页面收到立刻和解
 * （体型/开关/透明度当场生效），不等 ≤10s 的轮询兜底。core:event 已在
 * core:default 授权内（xiaomo:open-assistant 同款通道），旧安装壳同样支持。
 * 失败静默：宠物窗的轮询与 resize 监听仍是兜底路径。
 */
export async function notifyPetSettingsChanged(): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    const { emitTo } = await import("@tauri-apps/api/event");
    await emitTo("pet", "xiaomo:pet-settings", {});
    return true;
  } catch (error) {
    console.warn("[pet] 推送桌宠设置变更失败", error);
    return false;
  }
}

/**
 * 主窗里打开助手弹窗（桌宠菜单「找小茉聊聊」）：先唤主窗（可能藏在托盘），
 * 再 emitTo 把打开事件送到主窗——CustomEvent 不跨窗，core:event 已在
 * core:default 授权内，无需新权限/新命令（旧安装壳同样支持）。
 */
export async function openAssistantInMainWindow(): Promise<boolean> {
  if (!isPetRuntime()) return false;
  try {
    await showMainWindow();
    const { emitTo } = await import("@tauri-apps/api/event");
    await emitTo("main", "xiaomo:open-assistant", {});
    return true;
  } catch (error) {
    console.warn("[pet] 打开主窗助手失败", error);
    return false;
  }
}
