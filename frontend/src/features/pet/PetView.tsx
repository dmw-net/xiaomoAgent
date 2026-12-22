import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { useExitVisible } from "../../hooks/useExitVisible";
import { chatApi, settingsApi } from "../../api";
import type { PetSettings } from "../../types";
import { getPetWindowMoveGeneration, getPetWindowPosition, hidePetWindow, isPetRuntime, movePetWindow, openAssistantInMainWindow, petDesktopMetrics, refreshPetDesktopMetrics, resizePetWindow, setPetAlwaysOnTop, setPetHit, showMainWindow, startPetDragging, takePetDragRelease, type PetDesktopMetrics } from "../../lib/pet-window";
import { bodyToWindowPos, PET_BUBBLE_BOTTOM, PET_CHAR_TOP, PET_DEFAULT_SKIN, PET_HEIGHT_RATIO, PET_VIDEO_STYLE, animLabel, animUrl, pick, petHitFractions, petWindowBox, skinOf, windowToBodyPos } from "./petAssets";
import { createSquashDriver, landingSquash } from "./motion";
import { emitPetSettingsChanged } from "./petEvents";
import { startPetLink } from "./petLink";
import { createBaifanGame, type BaifanGame } from "./baifan/game";
import type { PetGameControl } from "./baifan/control";
import { loadCaps } from "../../lib/capsStore";
import { playExclusiveAudio } from "../../lib/audioBus";
import clickPopUrl from "../../assets/pet/sounds/click-pop.wav?url";
import PetMascot, { type PetAnimSpec } from "./PetMascot";

type PetMode = "idle" | "walk" | "sleep" | "work" | "play" | "react" | "baifan";

type DragState = {
  startX: number;
  startY: number;
  startClientX: number;
  startClientY: number;
  startScreenX: number;
  startScreenY: number;
  lastPointerX: number;
  lastPointerY: number;
  lastTime: number;
  vx: number;
  vy: number;
};

type Bounds = { width: number; height: number };

const skin = skinOf(PET_DEFAULT_SKIN);
const PHRASES = [
  "你好呀！",
  "今天也要开心哦～",
  "我在呢。",
  "要喝水吗？",
  "别太累了。",
  "陪你一会儿。",
  "小茉在等你。",
  "休息一下眼睛吧。",
];

function randomPhrase(): string {
  return PHRASES[Math.floor(Math.random() * PHRASES.length)] ?? "你好呀！";
}

/** 睡着时的拒绝台词：打扰类菜单点了不执行，只弹一句（原版 menu-actions 闸门同款语义）。 */
const SLEEP_REFUSE_TEXTS = ["Zzz……", "呼……呼……（睡得正香）", "唔……再睡五分钟……", "（翻了个身，继续睡）"];

/** 动作点播的分类清单：label 进菜单，pool 是该类的动作名（菜单直接点播）。 */
const ANIM_CATS: ReadonlyArray<{ label: string; pool: readonly string[] }> = [
  { label: "待机", pool: skin.idle },
  { label: "移动", pool: skin.walk },
  { label: "工作", pool: skin.work },
  { label: "玩耍", pool: skin.play },
  { label: "点击回应", pool: skin.click },
  { label: "碎碎念", pool: skin.whisper },
  { label: "吃饭", pool: skin.eat },
];

/** 飞出子面板的估算尺寸，仅用于定位时钳制窗口边界；实际高度由 DOM 实测再收口。 */
const FLYOUT_W = 184;
const FLYOUT_H = 280;

/** 抛掷接触面参数（对齐 dsh-pet physics/constants）：法向低速就贴住、不再反弹。
 *  没有这条，重力持续压向地面/墙时每帧都按恢复系数弹回，宠物会被弹离边缘并抖动
 *  ——贴着右/下边缘松手时表现为「怎么都贴不到边」，正是笔记本尺寸下最明显。 */
const FLING_RESTITUTION = 0.72;
const FLING_REST_NORMAL = 40;   // 法向速度低于它就归零贴住（px/s）
const FLING_REST_TANGENT = 15;  // 切向速度低于它判静止（px/s）
const FLING_FRICTION = 8;       // 切向摩擦系数（每秒衰减比例）
const FLING_GRAVITY = 2600;

/**
 * 1 逻辑像素 = 多少 CSS 像素：Tauri 逻辑像素按窗口缩放比换算物理像素（scale），
 * 页面 CSS 像素按 devicePixelRatio 换算物理像素。二者只在 DPR == scale 时相等；
 * 不等时（本机实测 DPR≈1.995、scale=1.75）所有「逻辑几何 → 页面 CSS」都必须乘这个比值，
 * 否则角色、命中层、菜单会比窗口盒模型大一圈，贴边时被屏幕裁掉。
 */
function cssPerLogical(metrics: PetDesktopMetrics): number {
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  const ratio = metrics.scale / dpr;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

/**
 * 独立窗「窗口 ∩ 屏幕」的可见区（窗口局部 **CSS 像素**）。原版大窗模型下本体锚在余量
 * 中心、能贴屏幕边缘，窗口左上角反而可能跑到屏幕外（透明余区无所谓）；菜单/飞出面板
 * portal 到 body 用窗口局部 CSS 坐标，若只 clamp 进窗口视口，贴边时会飞到屏幕外被 OS 裁
 * ——这里给出真正可见的矩形。屏幕与窗口位置都先换算到 CSS 像素再算，不能把逻辑坐标
 * 和 window.screen 的 CSS 坐标混在一起。
 */
function windowVisibleRect(bodyPos: { x: number; y: number }, size: number, metrics: PetDesktopMetrics): { x0: number; y0: number; x1: number; y1: number } {
  const box = petWindowBox(size);
  const win = bodyToWindowPos(bodyPos, size);
  const css = cssPerLogical(metrics);
  const sw = metrics.screenWidth * css;
  const sh = metrics.screenHeight * css;
  const winX = win.x * css;
  const winY = win.y * css;
  return {
    x0: Math.max(0, -winX),
    y0: Math.max(0, -winY),
    x1: Math.min(box.w * css, sw - winX),
    y1: Math.min(box.h * css, sh - winY),
  };
}

/**
 * 独立窗活动边界：原生上报的显示器逻辑尺寸（与存档 x/y、Tauri LogicalPosition 同空间）。
 * 不能读 window.screen.width/height——那是 CSS 像素，DPR 与窗口缩放比不等时会比逻辑屏幕
 * 小 14%，桌宠会被卡在离右下角还差一截的位置，拖到角上松手又被 clamp 弹回。
 */
function screenSize(metrics: PetDesktopMetrics): Bounds {
  return { width: metrics.screenWidth, height: metrics.screenHeight };
}

/** 内嵌形态在主窗口视口里活动：innerWidth/Height 就是视口 CSS 像素，与 inlineX/inlineY 同空间。 */
function viewportSize(): Bounds {
  return { width: window.innerWidth || 1920, height: window.innerHeight || 1080 };
}

function defaultPetPosition(size: number, bounds: Bounds): { x: number; y: number } {
  const petHeight = Math.round(size * PET_HEIGHT_RATIO);
  // 贴的是角色本体盒；透明窗口余量允许挂到屏幕外，不能再用 12/24px 安全边。
  return {
    x: Math.max(0, bounds.width - size),
    y: Math.max(0, bounds.height - petHeight),
  };
}

function clampPosition(x: number, y: number, size: number, bounds: Bounds): { x: number; y: number } {
  const petHeight = Math.round(size * PET_HEIGHT_RATIO);
  return {
    x: Math.min(Math.max(0, x), Math.max(0, bounds.width - size)),
    y: Math.min(Math.max(0, y), Math.max(0, bounds.height - petHeight)),
  };
}

/**
 * 桌宠视图。variant="window"（默认）：独立透明窗，位置即窗口位置，外壳钩子管点击穿透；
 * variant="inline"：主界面内嵌浮层，位置是视口内坐标，pointer-events 分层只在角色矩形可交互。
 * 形象由透明视频驱动（petAssets 的动作池），素材加载失败时 PetMascot 回退内置 SVG。
 */
export default function PetView({ variant = "window", externalSettings }: {
  variant?: "window" | "inline";
  /** 内嵌形态由 PetHost 下发实时快照，不自己拉设置。 */
  externalSettings?: PetSettings;
}): JSX.Element {
  const inline = variant === "inline";
  const [settings, setSettings] = useState<PetSettings | null>(null);
  const [mode, setMode] = useState<PetMode>("idle");
  const [anim, setAnim] = useState<PetAnimSpec>(() => ({ name: skin.idle[0] ?? "", loop: false, seq: 0 }));
  const [videoFailed, setVideoFailed] = useState(false);
  const [bubble, setBubble] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  /** 动作点播子菜单：dsh-pet 式两级飞出（分类面板 → 动画名面板），两种形态共用。 */
  const [animOpen, setAnimOpen] = useState(false);
  const [animCatOpen, setAnimCatOpen] = useState<string | null>(null);
  /** 一级分类面板落点；二级动画面板落点按触发分类项实测，避免盖回父面板。 */
  const [flyoutPos, setFlyoutPos] = useState<{ left: number; top: number } | null>(null);
  const [animFlyoutPos, setAnimFlyoutPos] = useState<{ left: number; top: number } | null>(null);
  /**
   * 主菜单左上角（容器坐标：独立窗=窗口局部，内嵌=视口）。
   * dsh-pet 同款：贴宠物右侧展开、右侧不足翻左侧，再钳进容器；
   * 不再写死窗口中心（贴右边缘时菜单会「跳到中间」）。null = 量测前用宠物锚点兜底。
   */
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const animBtnRef = useRef<HTMLButtonElement | null>(null);
  /** 一级分类面板 / 二级动画面板的 DOM，供定位与 hover 收起链使用。 */
  const catFlyoutRef = useRef<HTMLDivElement | null>(null);
  const animFlyoutRef = useRef<HTMLDivElement | null>(null);
  /** 当前 hover 的分类项，二级面板按它定位（不以「动作」按钮为基准，否则会盖回父面板）。 */
  const animCatBtnRef = useRef<HTMLButtonElement | null>(null);
  const hitRef = useRef<HTMLDivElement | null>(null);
  /** 鼠标整体离开菜单树的软定时（dsh-pet：200ms，期间任一面板 mouseover 取消）。 */
  const menuLeaveTimerRef = useRef<number | null>(null);
  /**
   * 只有鼠标真的进入过菜单树之后，离开才关。dsh-pet 菜单弹在右键坐标上、开局就盖住
   * 鼠标，所以它的 mouseover 立即进入；本实现菜单弹在宠物旁边、鼠标在宠物上（菜单外），
   * 若开局就允许 leave 关闭，用户右键后动一下鼠标（还没碰到菜单）就会被关掉并复原窗口。
   */
  const menuEverEnteredRef = useRef(false);
  /** 开关菜单的唯一入口：ref 同步置位——事件处理器里随后调用的守卫读 ref 才不吃旧值。 */
  const setMenu = useCallback((open: boolean): void => {
    menuOpenRef.current = open;
    setMenuOpen(open);
  }, []);
  /** 菜单退场：入口/退场都走 CSS，节点等淡出播完再卸载（pitfalls 1.4）。 */
  const menuExit = useExitVisible(menuOpen, "petMenuOut");
  const [pos, setPos] = useState({ x: 0, y: 0 });
  /** 原生桌面几何（逻辑屏幕尺寸 + 窗口缩放比）；首载与和解时刷新。 */
  const [metrics, setMetrics] = useState<PetDesktopMetrics>(() => petDesktopMetrics());
  const metricsRef = useRef<PetDesktopMetrics>(metrics);
  const cssRef = useRef(cssPerLogical(metrics));
  const applyMetrics = useCallback((next: PetDesktopMetrics): void => {
    metricsRef.current = next;
    cssRef.current = cssPerLogical(next);
    setMetrics(next);
  }, []);

  const settingsRef = useRef<PetSettings | null>(null);
  const modeRef = useRef<PetMode>("idle");
  const sleepStepRef = useRef<"start" | "loop" | "wake">("start");
  const lastIdleRef = useRef<string>(skin.idle[0] ?? "");
  const dragPoseRef = useRef(false);
  const posRef = useRef({ x: 0, y: 0 });
  const dragRef = useRef<DragState | null>(null);
  const nativeDragRef = useRef(false);
  const nativeDragPollRef = useRef<number | null>(null);
  const animRef = useRef<number | null>(null);
  const flingRef = useRef<number | null>(null);
  const velocityRef = useRef({ vx: 0, vy: 0 });
  const lastFrameRef = useRef(0);
  const stateTimerRef = useRef<number | null>(null);
  const bubbleTimerRef = useRef<number | null>(null);
  const movedRef = useRef(false);
  const lastPokeRef = useRef(0);
  const menuOpenRef = useRef(false);
  /** Q 弹挤压驱动（按原版曲线）：作用在舞台层，A/B 交换不会打断它。 */
  const squashRef = useRef<ReturnType<typeof createSquashDriver> | null>(null);
  if (squashRef.current === null) squashRef.current = createSquashDriver();
  const squash = squashRef.current;
  const stageRef = useRef<HTMLDivElement | null>(null);
  const squashNow = useCallback((depth?: number): void => {
    const el = stageRef.current;
    if (el) squash.start(el, depth);
  }, [squash]);
  /** 联动状态：生成中标记；最近一条来消息的联系人（气泡存续期内点桌宠跳转）。 */
  const linkGeneratingRef = useRef(false);
  const linkContactRef = useRef<{ id: string; at: number } | null>(null);
  /** 吃白饭小游戏：激活时接管桌宠的动画与位置（自治/联动/拖拽都给它让路）。 */
  const gameActiveRef = useRef(false);
  /** 游戏期窗口左上角的屏幕逻辑坐标：游戏坐标是窗口局部 CSS 像素，移动窗口时要加回这个原点。 */
  const gameOriginRef = useRef({ x: 0, y: 0 });
  /** 游戏场地（窗口）的 CSS 尺寸：命中盒占比按它换算，场地透明区继续点击穿透。 */
  const gameFieldRef = useRef<{ w: number; h: number } | null>(null);
  /** 游戏期命中盒上报节流（ms）：随宠物跑动更新，不能每帧都打 IPC。 */
  const gameHitAtRef = useRef(0);
  const clipEndCbRef = useRef<(() => void) | null>(null);
  /** 当前点播的动画名（吃白饭进度接口按它核对前台 video 是否已切到该片段）。 */
  const animSpecRef = useRef<{ name: string; loop: boolean }>({ name: skin.idle[0] ?? "", loop: false });
  const gameRef = useRef<BaifanGame | null>(null);
  const [gameOn, setGameOn] = useState(false);
  /** 朝向：追饭侧身跑按它镜像；游戏收场复位。 */
  const [facing, setFacingState] = useState<"front" | "left" | "right">("front");

  useEffect(() => { menuOpenRef.current = menuOpen; }, [menuOpen]);

  /** 活动边界：独立窗口按显示器逻辑尺寸（与存档 x/y 同空间），内嵌按主窗口视口。 */
  const petBounds = useCallback((): Bounds => (inline ? viewportSize() : screenSize(metricsRef.current)), [inline]);

  /** 位置唯一出口：next 是「本体屏幕位置」（存档 x/y 同语义）。独立窗形态把它换算成
   *  窗口左上角再移动 OS 窗口；内嵌形态只更新状态（渲染走 transform）。
   *  吃白饭游戏期例外：窗口固定在场地位置不动，next 是宠物在场地内的窗口局部 CSS 坐标，
   *  只更新页面状态（渲染用 --pet-offset-x/y 挪舞台）——若此时去挪窗口，米饭层/气泡/分数
   *  会跟着整个窗口一起平移，宠物在画面里反而追不上饭。 */
  const applyPos = useCallback((next: { x: number; y: number }): void => {
    posRef.current = next;
    setPos(next);
    if (gameActiveRef.current) {
      // 游戏期窗口固定在场地原点：命中盒按宠物在场地内的当前位置上报（节流），
      // 场地其余透明区保持点击穿透，否则整块场地会挡住下面所有窗口的鼠标。
      const pet = settingsRef.current;
      const field = gameFieldRef.current;
      const now = performance.now();
      if (!inline && pet && field && now - gameHitAtRef.current >= 120) {
        gameHitAtRef.current = now;
        const css = cssRef.current;
        const size = pet.size * css;
        setPetHit({
          left: next.x / field.w,
          top: (next.y + size * PET_CHAR_TOP) / field.h,
          right: (next.x + size) / field.w,
          bottom: (next.y + size * PET_HEIGHT_RATIO) / field.h,
        }, false);
      }
      return;
    }
    if (!inline) {
      const size = settingsRef.current?.size ?? 180;
      const win = bodyToWindowPos(next, size);
      void movePetWindow(win.x, win.y, getPetWindowMoveGeneration());
    }
  }, [inline]);

  /** 只同步页面状态；原生释放已经由 Rust 完成唯一一次窗口定位，不能再发逻辑坐标移动。 */
  const applyLocalPos = useCallback((next: { x: number; y: number }): void => {
    posRef.current = next;
    setPos(next);
  }, []);

  const say = useCallback((text: string, ms = 2600): void => {
    setBubble(text);
    if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current);
    bubbleTimerRef.current = window.setTimeout(() => setBubble(null), ms);
  }, []);

  /** 点击音效：单例 Audio 复用；自动播放策略拒绝时静默——音效只是锦上添花。 */
  const popRef = useRef<HTMLAudioElement | null>(null);
  const playPop = useCallback((): void => {
    if (!settingsRef.current?.sound) return;
    if (popRef.current === null) {
      popRef.current = new Audio(clickPopUrl);
      popRef.current.volume = 0.35;
    }
    const audio = popRef.current;
    try { audio.currentTime = 0; } catch { /* 个别实现重置失败就让它续播 */ }
    void audio.play().catch(() => undefined);
  }, []);

  /** 桌宠语音：把短句念出来。门控 voice 设置与语音合成能力卡；合成/播放失败静默降级为纯文字。 */
  const speak = useCallback((text: string): void => {
    if (!settingsRef.current?.voice) return;
    void (async () => {
      try {
        const caps = await loadCaps();
        if (!caps.textToSpeech) return;
        const { dataUrl } = await chatApi.synthesize(text);
        playExclusiveAudio(dataUrl, { onError: () => undefined });
      } catch { /* 语音是锦上添花，文字气泡照常 */ }
    })();
  }, []);

  const cancelAnim = useCallback((): void => {
    if (animRef.current !== null) cancelAnimationFrame(animRef.current);
    animRef.current = null;
  }, []);

  const cancelFling = useCallback((): void => {
    if (flingRef.current !== null) cancelAnimationFrame(flingRef.current);
    flingRef.current = null;
  }, []);

  const enter = useCallback((next: PetMode): void => {
    modeRef.current = next;
    setMode(next);
  }, []);

  const playAnim = useCallback((name: string, loop: boolean): void => {
    animSpecRef.current = { name, loop };
    setAnim((a) => ({ name, loop, seq: a.seq + 1 }));
  }, []);

  /**
   * 当前前台视频片段的播放进度（秒）；吃白饭用它取真实片长、判断期待片段尾段与追饭动画是否开播。
   * 只有前台 video 真的切到请求的片段后才返回进度——加载途中返回 null，调用方轮询等待。
   */
  const clipProgress = useCallback((): { name: string; currentTime: number; duration: number; paused: boolean } | null => {
    const stage = stageRef.current;
    if (!stage) return null;
    const video = stage.querySelector<HTMLVideoElement>(".pet-mascot-video:not(.is-back)");
    if (!video) return null;
    const name = animSpecRef.current.name;
    const url = animUrl(skin, name);
    if (!url || !video.currentSrc || !video.currentSrc.endsWith(url)) return null;
    if (!Number.isFinite(video.duration) || video.duration <= 0) return null;
    return { name, currentTime: video.currentTime, duration: video.duration, paused: video.paused };
  }, []);

  const toIdle = useCallback((): void => {
    enter("idle");
    const next = pick(skin.idle, lastIdleRef.current);
    lastIdleRef.current = next;
    playAnim(next, false);
  }, [enter, playAnim]);

  /** 非循环动作的兜底定时器：只在素材回退成 SVG（没有 onEnded）时兜底。
   *  视频路径一律由 onEnded 接续——固定时长定时器会把比它长的片段拦腰砍断
   *  （「写代码」约 10s，曾被 8s 定时器切掉尾巴）。 */
  const scheduleStateBack = useCallback((ms: number, from: PetMode): void => {
    if (!videoFailed) return;
    if (stateTimerRef.current !== null) window.clearTimeout(stateTimerRef.current);
    stateTimerRef.current = window.setTimeout(() => {
      if (modeRef.current === from) toIdle();
    }, ms);
  }, [toIdle, videoFailed]);

  const savePosition = useCallback((x: number, y: number): void => {
    const pet = settingsRef.current;
    if (!pet) return;
    // 两种形态坐标空间不同：桌面存屏幕坐标 x/y，内嵌存视口坐标 inlineX/inlineY。
    const patch = inline
      ? { inlineX: Math.round(x), inlineY: Math.round(y) }
      : { x: Math.round(x), y: Math.round(y) };
    void settingsApi.saveSettings({ pet: patch }).catch(() => undefined);
  }, [inline]);

  /** 上报角色头顶占比与交互态：外壳钩子按窗口矩形现场算命中，透明区点击穿透。
   *  内嵌形态靠 pointer-events 分层（pet-hit）解决遮挡，没有外壳钩子，上报跳过。 */
  const pushHitRect = useCallback((active: boolean): void => {
    if (inline) return;
    const size = settingsRef.current?.size;
    if (!size) return;
    setPetHit(petHitFractions(size), active);
  }, [inline]);

  /**
   * 设置与外壳窗口的和解：以服务端**同一份快照**为准，同时对齐页面体型与窗口尺寸。
   * 事件驱动的 resize 监听只是一次性信号——重拉失败一次（后端抖动）或被菜单守卫
   * 吞掉，页面就永远按旧体型渲染、窗口按新尺寸开着：角色越界被裁、气泡只剩下半截
   * （看上去像「高分屏适配」问题，其实几何全是逻辑像素、与分辨率无关）。
   * 轮询 / focus / 设置页跨窗推送 / resize 四路都汇到这里，任何一路失手其余兜底。
   */
  const reconcileFromServer = useCallback((): void => {
    if (inline) return;
    // 守卫放同步段：拖拽/甩抛/菜单/吃白饭期间窗口尺寸是刻意的临时态，不许按设置
    // 拽回去（游戏场地靠扩窗腾出来的，被 resize 监听缩回去就是场地当场坍塌）。
    if (dragRef.current || flingRef.current !== null) return;
    if (menuOpenRef.current || gameActiveRef.current) return;
    void (async () => {
      // 每次和解顺手刷新原生桌面几何（换屏/改缩放比例后逻辑屏宽、CSS 换算比都会变）。
      const m = await refreshPetDesktopMetrics();
      const snap = await settingsApi.fetchSettings();
      // 结算前复查：发起时干净、回落时可能已经在拖拽/开菜单了。
      if (dragRef.current || flingRef.current !== null) return;
      if (menuOpenRef.current || gameActiveRef.current) return;
      applyMetrics(m);
      const pet = snap.pet;
      if (!pet) return;
      // 与首载路径同一语义：设置里关了桌宠或移进主界面，就收窗（再召唤归设置页）。
      if (!pet.enabled || pet.displayMode === "in-app") {
        void hidePetWindow();
        return;
      }
      const box = petWindowBox(pet.size);
      // 页面体型与窗口尺寸出自同一份快照；尺寸没差就不发 set_size——同尺寸的
      // set_size 同样会触发一次 resize 事件，放开就是 250ms 一次的拉库打转。
      // 注意视口是 CSS 像素：期望值 = 逻辑窗口盒 × (窗口缩放比 / devicePixelRatio)，
      // 直接拿 innerWidth 和 box.w 比会永远不相等，把和解变成 250ms 一次的 resize 死循环。
      const css = cssPerLogical(m);
      const expectedW = box.w * css;
      const expectedH = box.h * css;
      if (Math.abs(window.innerWidth - expectedW) > 1 || Math.abs(window.innerHeight - expectedH) > 1) {
        void resizePetWindow(box.w, box.h);
      }
      settingsRef.current = pet;
      setSettings(pet);
      // 分辨率切换不产生任何事件（screen.availWidth/Height 静默变化）：
      // 每次和解顺手把位置钳回当前屏幕，旧分辨率存下的位置不至于开在屏外。
      const bounds = screenSize(metricsRef.current);
      const clamped = clampPosition(posRef.current.x, posRef.current.y, pet.size, bounds);
      if (clamped.x !== posRef.current.x || clamped.y !== posRef.current.y) applyPos(clamped);
      pushHitRect(false);
    })().catch(() => undefined); // 失败等下一轮：interval / focus / 推送 / resize 都是重试入口
  }, [applyMetrics, applyPos, inline, pushHitRect]);

  // 独立窗口形态：设置自取，窗口尺寸/位置/置顶/命中区一起同步。
  useEffect(() => {
    if (inline) return;
    let disposed = false;
    void (async () => {
      // 先拿原生桌面几何：后面算默认位/边界、以及 CSS 渲染比例都靠它，不能拿 CSS 屏幕凑合。
      const m = await refreshPetDesktopMetrics();
      if (disposed) return;
      applyMetrics(m);
      const snap = await settingsApi.fetchSettings();
      if (disposed) return;
      const pet = snap.pet ?? { enabled: true, displayMode: "desktop", size: 180, alwaysOnTop: true, randomActions: true, chatter: true };
      setSettings(pet);
      settingsRef.current = pet;
      document.body.dataset.pet = "1";
      const box = petWindowBox(pet.size);
      // 旧安装壳的 Rust 端没有「+1 再回目标值」的强制重合成（同值 set_size 是
      // no-op，逼不出 WM_SIZE），启动偶发错位帧页面侧感知不到也无法自愈——
      // 页面就绪后自己先 +1 再回目标值兜住旧壳；新壳重复一次无害（仅启动两发）。
      void resizePetWindow(box.w + 1, box.h + 1)
        .then(() => resizePetWindow(box.w, box.h));
      void setPetAlwaysOnTop(pet.alwaysOnTop);
      const bounds = screenSize(metricsRef.current);
      const start = typeof pet.x === "number" && typeof pet.y === "number"
        ? { x: pet.x, y: pet.y }
        : defaultPetPosition(pet.size, bounds);
      applyPos(clampPosition(start.x, start.y, pet.size, bounds));
      pushHitRect(false);
      if (snap.pet && !pet.enabled) void hidePetWindow();
    })().catch(() => { /* 设置读不到时保持静默，桌宠不抢主界面 */ });
    return () => {
      disposed = true;
      document.body.dataset.pet = "";
    };
  }, [applyMetrics, applyPos, inline, pushHitRect]);

  // 内嵌形态：PetHost 下发快照；首次到达定初始位，之后按存档位置重钳（体型/视口变化都走这里）。
  useEffect(() => {
    if (!inline || !externalSettings) return;
    setSettings(externalSettings);
    settingsRef.current = externalSettings;
    if (dragRef.current || flingRef.current !== null) return; // 拖拽/甩抛途中不吃快照，避免中途传送
    const pet = externalSettings;
    const start = typeof pet.inlineX === "number" && typeof pet.inlineY === "number"
      ? { x: pet.inlineX, y: pet.inlineY }
      : defaultPetPosition(pet.size, viewportSize());
    applyPos(clampPosition(start.x, start.y, pet.size, viewportSize()));
  }, [applyPos, externalSettings, inline]);

  // 体型可以在设置页随时改：外壳窗口尺寸跟着变，页面的 resize 事件是唯一可靠信号
  // （set_size 必触发）。debounce 后走和解：同步 --pet-size、窗口尺寸、位置与命中区，
  // 否则旧体型的画面塞在新尺寸的窗口里，角色只剩一个角。
  // 菜单/游戏/拖拽期间的扩缩窗是刻意的，守卫在 reconcileFromServer 里统一把关。
  useEffect(() => {
    if (inline || !settings?.enabled) return;
    let timer: number | null = null;
    const onResize = (): void => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(reconcileFromServer, 250);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [inline, reconcileFromServer, settings?.enabled]);

  // 和解的三路兜底：轮询（任何一次性失败 ≤10s 自愈）、窗口 focus、设置页跨窗推送。
  // 分辨率切换不触发 resize，位置重钳也靠这里的轮询完成。
  useEffect(() => {
    if (inline || !settings?.enabled || !isPetRuntime()) return;
    const reconcile = (): void => reconcileFromServer();
    const timer = window.setInterval(reconcile, 10_000);
    window.addEventListener("focus", reconcile);
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen("xiaomo:pet-settings", reconcile))
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined); // 非外壳/旧壳没有 event 权限：轮询与 resize 仍然兜底
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", reconcile);
      unlisten?.();
    };
  }, [inline, reconcileFromServer, settings?.enabled]);

  // 内嵌形态：主窗口视口变化（改尺寸、分屏）时把角色钳回视口内。
  useEffect(() => {
    if (!inline || !settings?.enabled) return;
    const onResize = (): void => {
      const pet = settingsRef.current;
      if (!pet || dragRef.current || flingRef.current !== null) return;
      applyPos(clampPosition(posRef.current.x, posRef.current.y, pet.size, viewportSize()));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [applyPos, inline, settings?.enabled]);

  // 预热点按反应池与待机首段：fetch 进 HTTP 缓存后，key=seq 重挂的 video 首播
  // 直接命中缓存，消除点击反应前的取片空白（首段动作最长、观感最明显）。
  // 失败静默——预热只是锦上添花，浏览器缓存策略由它自己定。
  useEffect(() => {
    const urls = [...skin.idle.slice(0, 1), ...skin.click].map((name) => animUrl(skin, name)).filter(Boolean);
    for (const url of urls) void fetch(url).catch(() => undefined);
  }, []);

  /** 从当前位置滑到 target；easing=linear 用于吃白饭追饭（恒速跑，对齐上游 line 位移），
   *  默认 inout 用于随机走位。duration<=0 立即落位（上游 instant 位移）。 */
  const animateTo = useCallback((target: { x: number; y: number }, duration: number, done: () => void, easing: "inout" | "linear" = "inout"): void => {
    cancelAnim();
    if (duration <= 0) {
      applyPos(target);
      done();
      return;
    }
    const start = { ...posRef.current };
    const startTime = performance.now();
    const step = (t: number): void => {
      const p = Math.min(1, (t - startTime) / duration);
      const ease = easing === "linear" ? p : p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      applyPos({
        x: start.x + (target.x - start.x) * ease,
        y: start.y + (target.y - start.y) * ease,
      });
      if (p < 1) animRef.current = requestAnimationFrame(step);
      else {
        animRef.current = null;
        done();
      }
    };
    animRef.current = requestAnimationFrame(step);
  }, [applyPos, cancelAnim]);

  const startWalk = useCallback((): void => {
    if (dragRef.current || menuOpenRef.current) return;
    const pet = settingsRef.current;
    if (!pet) return;
    const { width, height } = petBounds();
    const petHeight = Math.round(pet.size * PET_HEIGHT_RATIO);
    const target = {
      x: Math.random() * Math.max(0, width - pet.size),
      y: Math.random() * Math.max(0, height - petHeight),
    };
    enter("walk");
    playAnim(pick(skin.walk), true);
    animateTo(target, 2600, toIdle);
  }, [animateTo, dragRef, enter, menuOpenRef, petBounds, playAnim, toIdle]);

  const startSleep = useCallback((): void => {
    if (dragRef.current || menuOpenRef.current) return;
    sleepStepRef.current = "start";
    enter("sleep");
    playAnim(skin.sleepStart, false);
    say("晚安…", 2200);
  }, [dragging, enter, menuOpen, playAnim, say]);

  const wake = useCallback((): void => {
    sleepStepRef.current = "wake";
    enter("sleep");
    playAnim(skin.sleepEnd, false);
    say("醒醒！", 1600);
  }, [enter, playAnim, say]);

  const startWork = useCallback((): void => {
    if (dragRef.current || menuOpenRef.current) return;
    enter("work");
    playAnim(pick(skin.work), false);
    say("忙一下～", 1800);
    scheduleStateBack(8000, "work");
  }, [dragRef, enter, menuOpenRef, playAnim, say, scheduleStateBack]);

  const startPlay = useCallback((): void => {
    if (dragRef.current || menuOpenRef.current) return;
    enter("play");
    playAnim(pick(skin.play), false);
    say("玩一会儿！", 1600);
    scheduleStateBack(8000, "play");
  }, [dragRef, enter, menuOpenRef, playAnim, say, scheduleStateBack]);

  const toggleSleep = useCallback((): void => {
    if (modeRef.current === "sleep") {
      wake();
      return;
    }
    startSleep();
  }, [startSleep, wake]);

  /** 反应/动作播完的收尾：生成联动还挂着就继续工作循环，否则回待机。 */
  const settle = useCallback((): void => {
    if (linkGeneratingRef.current) {
      enter("work");
      playAnim(pick(skin.work), true);
      return;
    }
    toIdle();
  }, [enter, playAnim, toIdle]);

  /** 点击类反应的时长上限：部分回应片段长达 10s，戳一下就罢演十秒太拖。
   *  到点还停在 react 才收尾；片段比上限短时 onEnded 先到，这里空转一次。 */
  const capReaction = useCallback((ms: number): void => {
    if (stateTimerRef.current !== null) window.clearTimeout(stateTimerRef.current);
    stateTimerRef.current = window.setTimeout(() => {
      if (modeRef.current === "react") settle();
    }, ms);
  }, [settle]);

  // 联动联系人：小茉回复 → 工作状态；联系人来消息 → 反应 + 气泡（点桌宠跳转）。
  // 睡觉/拖拽/菜单打开时不打扰；生成途中不叠加新消息提示。
  // 位置注意：必须排在 capReaction 定义之后——依赖数组在渲染期取值，取早了就是 TDZ。
  useEffect(() => {
    if (!settings?.linkContacts) return;
    return startPetLink({
      onGeneratingStart: (_contactId, name) => {
        linkGeneratingRef.current = true;
        if (gameActiveRef.current || dragRef.current || flingRef.current !== null || menuOpenRef.current || modeRef.current === "sleep") return;
        enter("work");
        playAnim(pick(skin.work), true); // 生成中循环播；收尾由 onGeneratingEnd 接管
        say(`正在回复「${name}」…`, 8000);
      },
      onGeneratingEnd: (ok) => {
        linkGeneratingRef.current = false;
        if (modeRef.current !== "work" || dragRef.current || flingRef.current !== null || menuOpenRef.current) return;
        if (ok) {
          enter("react");
          playAnim(pick(skin.click), false);
          capReaction(3200);
          const line = "回复好了！";
          say(line, 2200);
          speak(line);
        } else {
          say("呜，回复失败了…", 2600);
          toIdle();
        }
      },
      onIncomingMessage: (contactId, name, preview) => {
        if (linkGeneratingRef.current || gameActiveRef.current || dragRef.current || flingRef.current !== null || menuOpenRef.current || modeRef.current === "sleep") return;
        linkContactRef.current = { id: contactId, at: Date.now() };
        enter("react");
        playAnim("dianji-huiying-haixiu-jingya", false); // 来消息固定用「害羞·惊讶」回应
        capReaction(3600);
        say(preview !== "" ? `「${name}」：${preview}` : `「${name}」来了新消息`, 4200);
      },
    });
  }, [capReaction, enter, playAnim, say, speak, settings?.linkContacts, toIdle]);

  // 吃白饭小游戏：激活时接管桌宠（自治/联动静默，拖拽打断收场），收场复位模式与独立窗尺寸。
  /** 游戏收场复位：游戏期 posRef 是窗口局部 CSS 像素（角色本体在场地内的位置），
   *  加回场地原点（窗口左上角逻辑坐标）就是本体屏幕位置；再恢复恒定窗口盒与偏移。 */
  const exitGameToBody = useCallback((): void => {
    if (inline) return;
    // 收场先停掉在途的追饭滑行：否则 rAF 会在窗口复位后继续按游戏坐标推 posRef/挪窗口。
    cancelAnim();
    const pet = settingsRef.current;
    if (pet) {
      const css = cssRef.current;
      const bodyRaw = {
        x: gameOriginRef.current.x + posRef.current.x / css,
        y: gameOriginRef.current.y + posRef.current.y / css,
      };
      const body = clampPosition(bodyRaw.x, bodyRaw.y, pet.size, screenSize(metricsRef.current));
      posRef.current = body;
      setPos(body);
      const box = petWindowBox(pet.size);
      void resizePetWindow(box.w, box.h);
      const win = bodyToWindowPos(body, pet.size);
      void movePetWindow(win.x, win.y, getPetWindowMoveGeneration());
    }
    gameFieldRef.current = null;
    pushHitRect(false);
  }, [cancelAnim, inline, pushHitRect]);

  const haltGame = useCallback((): void => {
    if (gameRef.current?.isRunning()) {
      // halt() 内部同步触发 onHalt：状态复位与窗口收口都在那里做，避免位置换算跑两遍。
      gameRef.current.halt("不吃了");
      return;
    }
    const wasActive = gameActiveRef.current;
    gameActiveRef.current = false;
    setGameOn(false);
    clipEndCbRef.current = null;
    setFacingState("front");
    enter("idle");
    if (wasActive) exitGameToBody();
  }, [enter, exitGameToBody]);

  const startGame = useCallback((): void => {
    if (gameRef.current === null) {
      const control: PetGameControl = {
        playAnim: (name, loop) => { enter("baifan"); playAnim(name, loop); },
        onClipEnd: (cb) => { clipEndCbRef.current = cb; },
        moveTo: (x, y, ms) => new Promise((resolve) => animateTo({ x, y }, ms, resolve, "linear")),
        pos: () => ({ ...posRef.current }),
        // 场地尺寸取开局算好的 CSS 尺寸，不等 resize IPC 落地——否则首帧还按旧窗视口算地面线。
        viewport: () => gameFieldRef.current ?? { w: window.innerWidth, h: window.innerHeight },
        say: (text, ms) => say(text, ms),
        // 游戏几何全在 CSS 像素（视口/米饭层），宠物尺寸也换算到 CSS 像素，跟渲染一致。
        petSize: () => (settingsRef.current?.size ?? 180) * cssRef.current,
        setFacing: (dir) => setFacingState(dir),
        progress: clipProgress,
      };
      gameRef.current = createBaifanGame(control);
      gameRef.current.setOnHalt(() => {
        gameActiveRef.current = false;
        setGameOn(false);
        clipEndCbRef.current = null;
        setFacingState("front");
        enter("idle");
        exitGameToBody();
      });
    }
    gameActiveRef.current = true;
    setGameOn(true);
    if (!inline) {
      // 独立窗口：扩出游乐场。场地必须整块留在屏幕内——桌宠平时可以贴在屏幕右下角，
      // 若把窗左上角直接放在本体当前位置再向右下扩，场地会整块伸到屏幕外（点「吃白饭」
      // 后宠物追着地面跑出屏幕底部）。先把场地按屏幕钳进可视范围，再算角色在场地内的
      // 游戏坐标（窗口局部 CSS 像素）。
      const pet = settingsRef.current;
      if (pet) {
        const bounds = screenSize(metricsRef.current);
        const bodyH = Math.round(pet.size * PET_HEIGHT_RATIO);
        const growW = Math.max(280, 600 - pet.size);
        // 大屏宠物的场地高度也要收在屏幕内，否则高体型时窗口本身就比屏幕高。
        const growH = Math.max(120, Math.min(420, Math.floor(bounds.height - bodyH)));
        const gw = pet.size + growW;
        const gh = bodyH + growH;
        const bodyPos = posRef.current;
        const origin = {
          x: Math.min(Math.max(0, bodyPos.x), Math.max(0, bounds.width - gw)),
          y: Math.min(Math.max(0, bodyPos.y), Math.max(0, bounds.height - gh)),
        };
        const css = cssRef.current;
        gameOriginRef.current = origin;
        gameFieldRef.current = { w: gw * css, h: gh * css };
        posRef.current = { x: (bodyPos.x - origin.x) * css, y: (bodyPos.y - origin.y) * css };
        setPos(posRef.current);
        void resizePetWindow(gw, gh);
        void movePetWindow(origin.x, origin.y, getPetWindowMoveGeneration());
        // 命中盒按宠物在场地内的实际位置上报（active=false）：只有角色本体可交互，
        // 场地透明区继续点击穿透，不会整块挡住底下的窗口。
        gameHitAtRef.current = performance.now();
        const petCss = pet.size * css;
        setPetHit({
          left: posRef.current.x / (gw * css),
          top: (posRef.current.y + petCss * PET_CHAR_TOP) / (gh * css),
          right: (posRef.current.x + petCss) / (gw * css),
          bottom: (posRef.current.y + petCss * PET_HEIGHT_RATIO) / (gh * css),
        }, false);
      }
    }
    enter("baifan");
    gameRef.current.start(skin.baifan);
  }, [animateTo, clipProgress, enter, exitGameToBody, inline, playAnim, say]);

  /** 菜单/拖拽打断游戏：开着才收场。 */
  const haltGameIfRunning = useCallback((): void => {
    if (gameRef.current?.isRunning()) haltGame();
  }, [haltGame]);

  /**
   * 主菜单落点（dsh-pet pickPanelPosition 同款）：贴宠物右侧展开，右侧放不下翻到左侧，
   * 再钳进容器。菜单 DOM 在 .pet-menu-backdrop（inset:0）里，内联 left/top 是窗口局部坐标：
   * - 独立窗：原版大窗模型下宠物恒定锚在窗口内 (offsetX, offsetY)（余量中心），不再有
   *   菜单期反向平移；窗口尺寸恒 ≥ MENU_CAP，菜单天然 clamp 得下。
   * - 内嵌：菜单 portal 到 body，容器就是视口，宠物锚点 = pos。
   * 量测真实 rect（项数/字体变化不写死尺寸），两方向都钳；退场期间不重算。
   */
  useLayoutEffect(() => {
    if (!menuOpen || menuExit.closing || !settings) return;
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const gap = 6;
    const css = cssPerLogical(metrics);
    // 菜单 left/top 与量测 rect 都是窗口局部 CSS 像素：独立窗的锚点/体型也必须换算到 CSS，
    // 可见区同样按 CSS 像素算（逻辑几何直接当 CSS 用会在 DPR≠缩放比时错位/误判出界）。
    const petW = inline ? settings.size : settings.size * css;
    const box = petWindowBox(settings.size);
    // 独立窗按「窗口 ∩ 屏幕」可见区 clamp（贴边时窗口左上角在屏外，菜单不能被裁）；
    // 内嵌按整个视口。可见区在窗口局部 CSS 坐标，与菜单内联 left/top 同空间。
    const vis = inline
      ? { x0: 0, y0: 0, x1: window.innerWidth, y1: window.innerHeight }
      : windowVisibleRect(pos, settings.size, metrics);
    // 独立窗：宠物在窗口局部的固定锚点；内嵌：视口坐标就是 pos。
    const petLeft = inline ? pos.x : box.offsetX * css;
    const petTop = inline ? pos.y : box.offsetY * css;
    const clamp = (v: number, lo: number, hi: number, size: number): number =>
      Math.max(lo + pad, Math.min(v, Math.max(lo + pad, hi - size - pad)));
    let left = petLeft + petW + gap;
    if (left + rect.width > vis.x1 - pad) {
      const flipped = petLeft - rect.width - gap;
      left = flipped >= vis.x0 + pad ? flipped : clamp(left, vis.x0, vis.x1, rect.width);
    }
    const top = clamp(petTop, vis.y0, vis.y1, rect.height);
    setMenuPos((prev) =>
      prev && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5 ? prev : { left, top });
  }, [inline, menuOpen, menuExit.closing, metrics, pos.x, pos.y, settings]);

  /**
   * 两级飞出面板定位（dsh-pet 式）：子面板以**父面板**为基准往右摆，右侧放不下翻到左侧，
   * 垂直对齐触发项，钳进视口。以父面板而非触发项为翻转基准——触发项长在父面板里，
   * 按它往左翻必然盖回父面板（position.ts 的同一条教训）。
   * 两种形态都要算——独立窗曾在这里 !inline 早退，「动作」点了完全没反应（死代码）。
   * 必须挂在 hooks 区（提前 return 之前）：放渲染段后面就是 React #310 少 hooks 崩溃。
   */
  useEffect(() => {
    if (!animOpen) {
      setFlyoutPos(null);
      setAnimFlyoutPos(null);
      return;
    }
    const timer = window.setTimeout(() => {
      const menu = menuRef.current;
      const btn = animBtnRef.current;
      if (!menu || !btn) { setFlyoutPos(null); return; }
      const m = menu.getBoundingClientRect();
      const b = btn.getBoundingClientRect();
      const pet = settingsRef.current;
      const vis = !inline && pet
        ? windowVisibleRect(posRef.current, pet.size, metricsRef.current)
        : { x0: 0, y0: 0, x1: window.innerWidth, y1: window.innerHeight };
      const vwClamp = (left: number): number => Math.max(vis.x0 + 8, Math.min(left, vis.x1 - 8 - FLYOUT_W));
      // 一级：贴主菜单右侧，放不下翻到左侧。
      let left = m.right + 4;
      if (left + FLYOUT_W > vis.x1 - 8) left = m.left - 4 - FLYOUT_W;
      const top = Math.max(vis.y0 + 8, Math.min(b.top, vis.y1 - 8 - FLYOUT_H));
      setFlyoutPos({ left: vwClamp(left), top });
    }, 30);
    return () => window.clearTimeout(timer);
  }, [animOpen, inline]);

  // 二级动画面板：以一级面板为基准，hover 到分类项时重算；右侧不足翻左侧，垂直对齐该项。
  useEffect(() => {
    if (!animOpen || !animCatOpen) { setAnimFlyoutPos(null); return; }
    const timer = window.setTimeout(() => {
      const parent = catFlyoutRef.current;
      const item = animCatBtnRef.current;
      if (!parent || !item) { setAnimFlyoutPos(null); return; }
      const p = parent.getBoundingClientRect();
      const it = item.getBoundingClientRect();
      const pet = settingsRef.current;
      const vis = !inline && pet
        ? windowVisibleRect(posRef.current, pet.size, metricsRef.current)
        : { x0: 0, y0: 0, x1: window.innerWidth, y1: window.innerHeight };
      const clampLeft = (v: number): number => Math.max(vis.x0 + 8, Math.min(v, vis.x1 - 8 - FLYOUT_W));
      let left = p.right + 4;
      if (left + FLYOUT_W > vis.x1 - 8) left = p.left - 4 - FLYOUT_W;
      const top = Math.max(vis.y0 + 8, Math.min(it.top, vis.y1 - 8 - FLYOUT_H));
      setAnimFlyoutPos({ left: clampLeft(left), top });
    }, 20);
    return () => window.clearTimeout(timer);
  }, [animOpen, animCatOpen]);

  /**
   * 长列表滚动与贴边：上面定位用 FLYOUT_H 作估算高度，实际面板项数可能远超它
   * （dsh-pet 的动画池几十项）。CSS 已给 max-height: calc(100vh - 16px) + overflow-y:auto
   * 让面板内部可滚，但 top 若按估算高度钳，面板底部会伸出视口——滚了也看不到一半。
   * 这里在面板渲染后量测真实高度，把 top 重新钳到「视口 - 实际高」，短列表不动。
   */
  useLayoutEffect(() => {
    if (!flyoutPos) return;
    const el = catFlyoutRef.current;
    if (!el) return;
    // 面板高度变化时（展开分类、长列表渲染、视口缩放）重新钳 top。
    const fit = (): void => {
      const h = el.getBoundingClientRect().height;
      const pet = settingsRef.current;
      const vis = !inline && pet
        ? windowVisibleRect(posRef.current, pet.size, metricsRef.current)
        : { y0: 0, y1: window.innerHeight };
      const fitted = Math.max(vis.y0 + 8, Math.min(flyoutPos.top, vis.y1 - 8 - h));
      if (Math.abs(fitted - flyoutPos.top) > 0.5) {
        setFlyoutPos((prev) => (prev ? { ...prev, top: fitted } : prev));
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [animOpen, flyoutPos?.top, flyoutPos?.left]);

  useLayoutEffect(() => {
    if (!animFlyoutPos) return;
    const el = animFlyoutRef.current;
    if (!el) return;
    const fit = (): void => {
      const h = el.getBoundingClientRect().height;
      const pet = settingsRef.current;
      const vis = !inline && pet
        ? windowVisibleRect(posRef.current, pet.size, metricsRef.current)
        : { y0: 0, y1: window.innerHeight };
      const fitted = Math.max(vis.y0 + 8, Math.min(animFlyoutPos.top, vis.y1 - 8 - h));
      if (Math.abs(fitted - animFlyoutPos.top) > 0.5) {
        setAnimFlyoutPos((prev) => (prev ? { ...prev, top: fitted } : prev));
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [animCatOpen, animFlyoutPos?.top, animFlyoutPos?.left]);

  /** 非循环动画播完的接续：待机链、睡觉三段链、其余 settle。 */
  const onAnimEnded = useCallback((): void => {
    if (gameActiveRef.current) {
      // 吃白饭游戏接管片段接续：它登记的回调决定下一段
      const cb = clipEndCbRef.current;
      clipEndCbRef.current = null;
      cb?.();
      return;
    }
    const m = modeRef.current;
    if (m === "idle") {
      const next = pick(skin.idle, lastIdleRef.current);
      lastIdleRef.current = next;
      playAnim(next, false);
      return;
    }
    if (m === "sleep") {
      if (sleepStepRef.current === "start") {
        sleepStepRef.current = "loop";
        playAnim(skin.sleepLoop, true);
      } else if (sleepStepRef.current === "wake") {
        settle();
      }
      return;
    }
    settle();
  }, [playAnim, settle]);

  // 素材回退成 SVG 后没有 onEnded：睡觉与即时反应靠定时器收尾，行为对齐视频路径。
  useEffect(() => {
    if (!videoFailed || (mode !== "sleep" && mode !== "react")) return;
    const ms = mode === "sleep" ? 9000 : 3200;
    const timer = window.setTimeout(() => {
      if (modeRef.current === mode) toIdle();
    }, ms);
    return () => window.clearTimeout(timer);
  }, [mode, toIdle, videoFailed]);

  useEffect(() => {
    if (!settings?.randomActions || !settings.enabled) return;
    const canWalk = settings.autoWalk !== false;
    const timer = window.setInterval(() => {
      if (dragRef.current || menuOpenRef.current || modeRef.current !== "idle") return;
      const roll = Math.random();
      // 不把「睡觉」放进随机池：睡下后要等人点醒，随机睡死不符合陪伴的直觉。
      // 自动走位关掉时，原本走位的概率改走「原地说话」（仍不动位置），其余阈值不变。
      if (canWalk && roll < 0.36) startWalk();
      else if (roll >= 0.36 && roll < 0.66) startWork();
      else if (roll >= 0.66 && roll < 0.92) startPlay();
      else say(randomPhrase(), 2200);
    }, 18_000);
    return () => window.clearInterval(timer);
  }, [dragRef, menuOpenRef, mode, say, settings?.enabled, settings?.randomActions, settings?.autoWalk, startPlay, startWalk, startWork]);

  useEffect(() => {
    if (!settings?.chatter || !settings.enabled) return;
    const timer = window.setInterval(() => {
      if (dragRef.current || menuOpenRef.current || modeRef.current !== "idle") return;
      // 碎碎念配说话动作；正在睡时完全安静，不打扰。
      const phrase = randomPhrase();
      enter("react");
      playAnim(pick(skin.whisper), false);
      say(phrase, 2400);
      speak(phrase);
    }, 42_000);
    return () => window.clearInterval(timer);
  }, [dragRef, enter, menuOpenRef, playAnim, say, speak, settings?.chatter, settings?.enabled, mode]);

  useEffect(() => () => {
    cancelAnim();
    cancelFling();
    if (stateTimerRef.current !== null) window.clearTimeout(stateTimerRef.current);
    if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current);
  }, [cancelAnim, cancelFling]);

  /** 气泡存续期内点桌宠 = 去看那位来消息的联系人。内嵌精确跳会话；桌面唤起主窗。 */
  const jumpToLinkContact = (): boolean => {
    const link = linkContactRef.current;
    if (!link || Date.now() - link.at > 6_000) return false;
    if (inline) {
      window.dispatchEvent(new CustomEvent("xiaomo:open-contact", { detail: { contactId: link.id } }));
    } else {
      void showMainWindow();
    }
    linkContactRef.current = null;
    return true;
  };

  const poke = (): void => {
    if (movedRef.current) return;
    const now = performance.now();
    // 300ms 去重：连点两下只反应一次（原版没有双击手势，睡觉只在菜单里）。
    if (now - lastPokeRef.current < 300) return;
    lastPokeRef.current = now;
    // 点击（松手）一刻全套反馈一起上：Q 弹挤压 + pop 音效（原版 onClick 同款时序，
    // 压的是回应片段就位后的首帧——舞台级挤压对 A/B 交换免疫，视觉等价）。
    squashNow();
    playPop();
    if (modeRef.current === "sleep") {
      wake();
      return;
    }
    if (jumpToLinkContact()) return;
    enter("react");
    playAnim(pick(skin.click), false);
    capReaction(3200);
    const phrase = randomPhrase();
    say(phrase, 2200);
    speak(phrase);
  };

  const startFling = (vx: number, vy: number): void => {
    cancelFling();
    const pet = settingsRef.current;
    const size = pet?.size ?? 280;
    const petHeight = Math.round(size * PET_HEIGHT_RATIO);
    const { width, height } = petBounds();
    const stageEl = stageRef.current;
    const maxX = Math.max(0, width - size);
    const maxY = Math.max(0, height - petHeight);
    // 贴边松手（把宠物抵在墙角/边缘再松手）：朝墙的速度分量归零，让宠物就地贴住。
    // 否则这点速度会走碰撞反弹把宠物从边缘弹开，看起来像「怎么都贴不到边」——
    // 笔记本小屏上尤其明显（弹开几十像素就是一大截）。中段甩向墙不受影响，碰撞照常。
    const at = posRef.current;
    let ivx = vx;
    let ivy = vy;
    if (at.x <= 1 && ivx < 0) ivx = 0;
    if (at.x >= maxX - 1 && ivx > 0) ivx = 0;
    if (at.y <= 1 && ivy < 0) ivy = 0;
    if (at.y >= maxY - 1 && ivy > 0) ivy = 0;
    const step = (t: number): void => {
      const last = lastFrameRef.current || t;
      const dt = Math.min(0.05, Math.max(0.001, (t - last) / 1000));
      lastFrameRef.current = t;
      let { x, y } = posRef.current;
      let { vx: cvx, vy: cvy } = velocityRef.current;
      // 接触本步：记录撞到哪几条边（左/右/上/下），供末端判静止。
      const edges: Array<"left" | "right" | "top" | "bottom"> = [];
      let landingImpact = 0;
      cvy += FLING_GRAVITY * dt;
      x += cvx * dt;
      y += cvy * dt;
      // 原版 resolveContact：法向低速就贴住归零，高速才按恢复系数反弹；
      // 切向只按摩擦衰减、不改方向。这样重力持续压向同一面时不会每帧弹回
      // （贴边抖动 / 怎么都贴不到边），同时保留高速甩出去撞墙的碰撞反馈。
      if (x < 0) {
        x = 0;
        if (Math.abs(cvx) < FLING_REST_NORMAL) cvx = 0; else cvx = -cvx * FLING_RESTITUTION;
        cvy *= Math.max(0, 1 - FLING_FRICTION * dt);
        edges.push("left");
      } else if (x > maxX) {
        x = maxX;
        if (Math.abs(cvx) < FLING_REST_NORMAL) cvx = 0; else cvx = -cvx * FLING_RESTITUTION;
        cvy *= Math.max(0, 1 - FLING_FRICTION * dt);
        edges.push("right");
      }
      if (y < 0) {
        y = 0;
        // 扣掉本帧重力增量再判：贴顶时那点积压不该触发反弹（否则永远贴不住）。
        const approach = Math.abs(cvy) - FLING_GRAVITY * dt;
        if (approach < FLING_REST_NORMAL) cvy = 0; else cvy = -cvy * FLING_RESTITUTION;
        cvx *= Math.max(0, 1 - FLING_FRICTION * dt);
        edges.push("top");
      } else if (y > maxY) {
        landingImpact = Math.abs(cvy) - FLING_GRAVITY * dt; // 触底前的真实冲击速度
        y = maxY;
        if (landingImpact < FLING_REST_NORMAL) cvy = 0; else cvy = -cvy * FLING_RESTITUTION;
        cvx *= Math.max(0, 1 - FLING_FRICTION * dt);
        edges.push("bottom");
        // 落地挤压只在从空中撞地的那帧触发（impact 足够大才可见），贴地滑行不重发。
        if (landingImpact > FLING_REST_NORMAL && stageEl) {
          squash.start(stageEl, landingSquash(landingImpact));
        }
      }
      applyPos({ x, y });
      velocityRef.current = { vx: cvx, vy: cvy };
      // 原版 isRestingOnContacts：碰到面且法向≈0、切向低速才落定。
      // 比旧的「y 贴底 + 双速度阈值」更严，贴右/下边缘松手会真正停在边缘。
      const resting = edges.length > 0 && edges.every((edge) => {
        if (edge === "left" || edge === "right") {
          return Math.abs(cvx) < 1 && Math.abs(cvy) < FLING_REST_TANGENT;
        }
        return Math.abs(cvy) < 1 && Math.abs(cvx) < FLING_REST_TANGENT;
      });
      if (resting) {
        cancelFling();
        savePosition(x, y);
        pushHitRect(false);
        // 甩抛落地：睡着的继续睡，其余回待机链（生成联动挂着就继续工作循环）。
        if (modeRef.current === "sleep") {
          sleepStepRef.current = "loop";
          playAnim(skin.sleepLoop, true);
        } else {
          settle();
        }
        return;
      }
      flingRef.current = requestAnimationFrame(step);
    };
    velocityRef.current = { vx: ivx, vy: ivy };
    lastFrameRef.current = performance.now();
    flingRef.current = requestAnimationFrame(step);
  };

  const stopNativeDragPoll = useCallback((): void => {
    if (nativeDragPollRef.current !== null) window.clearInterval(nativeDragPollRef.current);
    nativeDragPollRef.current = null;
  }, []);

  /** 原生拖动结束：按释放坐标落位，再接回甩抛物理（内嵌形态同款撞边界/落地挤压）。
   *  原生拖动期间窗口由外壳逐帧直移、WebView 收不到 pointermove，速度只能由 Rust
   *  采样随释放上报；旧壳没有速度时退化为「松手即落位」，不改变老行为。 */
  const finishNativeDrag = useCallback((
    releasedPosition: { x: number; y: number } | null = null,
    velocity: { x: number; y: number } | null = null,
  ): void => {
    const d = dragRef.current;
    if (!d || !nativeDragRef.current) return;
    nativeDragRef.current = false;
    stopNativeDragPoll();
    dragRef.current = null;
    setDragging(false);
    dragPoseRef.current = false;
    pushHitRect(false);
    const pet = settingsRef.current;
    if (!pet) return;
    const commit = (actualWindow: { x: number; y: number } | null): void => {
      // 原生层返回的是窗口左上角；存档/边界是本体屏幕位置，先退掉余量偏移。
      const point = actualWindow
        ? windowToBodyPos(actualWindow, pet.size)
        : posRef.current;
      const next = clampPosition(point.x, point.y, pet.size, screenSize(metricsRef.current));
      applyLocalPos(next);
      savePosition(next.x, next.y);
      // 有速度就接回甩抛：startFling 从 posRef（刚提交的落点）起跑，自行撞墙反弹、
      // 落地挤压并存档收尾（resting 分支含睡觉续播）。没速度（旧壳/采样失败）走原地收尾。
      if (velocity) {
        startFling(velocity.x, velocity.y);
      } else if (modeRef.current === "sleep") {
        sleepStepRef.current = "loop";
        playAnim(skin.sleepLoop, true);
      } else {
        settle();
      }
    };
    if (releasedPosition) {
      commit(releasedPosition);
    } else {
      void getPetWindowPosition().then(commit);
    }
  }, [applyLocalPos, playAnim, pushHitRect, savePosition, settle, skin.sleepLoop, startFling, stopNativeDragPoll]);

  // Windows 的原生拖动循环可能吞掉 React pointerup；窗口级监听覆盖能送回 WebView 的情况，
  // 全局钩子轮询则覆盖系统拖动循环直接结束在窗口外的情况。
  useEffect(() => {
    if (inline) return;
    const onPointerEnd = (): void => {
      // pointerup 可能先于 Rust 侧全局钩子到达。此时不能直接读取窗口位置：
      // 原生拖动仍停在工作区边界，提前提交会把释放后的整屏位置弹回旧坐标。
      if (!nativeDragRef.current) return;
      void takePetDragRelease().then(({ released, position, velocity }) => {
        if (released) finishNativeDrag(position, velocity);
      });
    };
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    return () => {
      window.removeEventListener("pointerup", onPointerEnd, true);
      window.removeEventListener("pointercancel", onPointerEnd, true);
      stopNativeDragPoll();
    };
  }, [finishNativeDrag, inline, stopNativeDragPoll]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    nativeDragRef.current = false;
    stopNativeDragPoll();
    movedRef.current = false;
    haltGameIfRunning(); // 抓桌宠 = 吃白饭收场
    cancelAnim();
    cancelFling();
    if (stateTimerRef.current !== null) window.clearTimeout(stateTimerRef.current);
    if (settingsRef.current?.lockPosition) return; // 锁定位置：不拖拽，点击反应照常
    e.currentTarget.setPointerCapture(e.pointerId);
    dragPoseRef.current = false;
    dragRef.current = {
      startX: posRef.current.x,
      startY: posRef.current.y,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startScreenX: e.screenX,
      startScreenY: e.screenY,
      lastPointerX: inline ? e.clientX : e.screenX,
      lastPointerY: inline ? e.clientY : e.screenY,
      lastTime: performance.now(),
      vx: 0,
      vy: 0,
    };
    setDragging(true);
    setMenu(false);
    // 拖拽期间钩子不介入，窗口保持可交互；松手后再恢复穿透判定。
    pushHitRect(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    const now = performance.now();
    const dt = Math.max(1, now - d.lastTime);
    // 独立窗口拖拽直接用全局 screen 坐标：窗口由异步 IPC 跟随指针移动时，
    // client 坐标会随窗口位置变化，用 posRef + client 反推会把 IPC 延迟计入偏移。
    // 内嵌桌宠仍在同一视口内，以 client 坐标计算位移。
    const pointerX = inline ? e.clientX : e.screenX;
    const pointerY = inline ? e.clientY : e.screenY;
    const deltaX = inline ? e.clientX - d.startClientX : e.screenX - d.startScreenX;
    const deltaY = inline ? e.clientY - d.startClientY : e.screenY - d.startScreenY;
    const pet = settingsRef.current;
    const size = pet?.size ?? 280;
    const next = clampPosition(
      d.startX + deltaX,
      d.startY + deltaY,
      size,
      petBounds(),
    );
    if (!inline && nativeDragRef.current) return;
    if (!inline && Math.hypot(next.x - d.startX, next.y - d.startY) > 4) {
      movedRef.current = true;
      if (!dragPoseRef.current && !videoFailed) {
        // 拖离原位后换「被拖拽悬空」姿势；单击不动不算拖。
        dragPoseRef.current = true;
        playAnim(pick(skin.drag), true);
      }
      // 先记住当前指针，再切进原生拖动；旧壳没有该命令时回退到手动路径。
      d.lastPointerX = pointerX;
      d.lastPointerY = pointerY;
      d.lastTime = now;
      nativeDragRef.current = true;
      void startPetDragging().then((started) => {
        if (!started) {
          nativeDragRef.current = false;
          // 命令不存在或原生拖动失败：保留旧实现作为兼容回退。
          if (dragRef.current === d) applyPos(next);
          return;
        }
        if (!nativeDragRef.current || nativeDragPollRef.current !== null) return;
        nativeDragPollRef.current = window.setInterval(() => {
          void takePetDragRelease().then(({ released, position, velocity }) => {
            if (released) finishNativeDrag(position, velocity);
          });
        }, 50);
      });
      return;
    }
    if (Math.hypot(next.x - d.startX, next.y - d.startY) > 4) movedRef.current = true;
    if (movedRef.current && !dragPoseRef.current && !videoFailed) {
      // 拖离原位后换「被拖拽悬空」姿势；单击不动不算拖。
      dragPoseRef.current = true;
      playAnim(pick(skin.drag), true);
    }
    const newVx = ((pointerX - d.lastPointerX) / dt) * 1000;
    const newVy = ((pointerY - d.lastPointerY) / dt) * 1000;
    d.vx = d.vx * 0.6 + newVx * 0.4;
    d.vy = d.vy * 0.6 + newVy * 0.4;
    d.lastPointerX = pointerX;
    d.lastPointerY = pointerY;
    d.lastTime = now;
    applyPos(next);
  };

  const onPointerUp = (): void => {
    if (nativeDragRef.current) {
      // 原生拖动只由全局释放信号收尾，避免与物理窗口重新定位产生竞态。
      void takePetDragRelease().then(({ released, position, velocity }) => {
        if (released) finishNativeDrag(position, velocity);
      });
      return;
    }
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    setDragging(false);
    dragPoseRef.current = false;
    // 单击（未拖动）也必须把交互态交还钩子：命中标志残留会让整个透明窗永久可交互——
    // 点角色外的空白也触发反应、还挡住底下应用的点击。
    pushHitRect(false);
    if (!movedRef.current) {
      // pointerCancel 走到这里时不会有 click 跟进：pointerdown 已掐掉走路的滑行动画，
      // 不收尾角色就停在半空原地扑腾。睡着的别惊动，其余回待机。
      if (modeRef.current === "walk") toIdle();
      return;
    }
    // 无论快慢，松手都进物理：有速度甩出去，没速度就地自由落体砸到底部（dsh-pet 手感）。
    // 落地结算在 startFling 的 resting 分支：存位置、恢复状态、重报命中区。
    startFling(d.vx, d.vy);
  };

  const onContextMenu = (e: ReactMouseEvent<HTMLDivElement>): void => {
    e.preventDefault();
    setAnimOpen(false);
    setAnimCatOpen(null);
    setFlyoutPos(null);
    setAnimFlyoutPos(null);
    setMenuPos(null); // 清掉上次落点，量测 effect 会按当前宠物位置重算
    menuEverEnteredRef.current = false; // 新菜单：鼠标是否进过要重新判定
    setMenu(true);
    if (!inline) {
      // 开菜单前停住飞行中的宠物（dsh-pet stopThrow 同款）：菜单是窗口内静态
      // 布局，宠物继续滑走会和它错位。就地落位，不弹回角落。
      if (flingRef.current !== null) {
        cancelFling();
        savePosition(posRef.current.x, posRef.current.y);
      }
      // 原版模型：窗口尺寸恒定（召唤时就按菜单需求留够余量），菜单 clamp 进
      // 「窗口 ∩ 屏幕」，右键不再扩窗/挪窗——这是「右键桌宠不变大」的根因。
      // 菜单悬停期间整窗放行，关菜单交还命中盒（钩子按本体盒判定）。
      pushHitRect(true);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      movedRef.current = false; // 键盘戳不背上次拖拽的锅：movedRef 只在 pointerdown 里清
      poke(); // poke 内含 Q 弹挤压与音效，键盘同样有反馈
    }
  };

  const menuAction = (action: string, anim?: string): void => {
    // 睡觉闸门（原版 menu-actions 同款）：打扰类动作睡着时只弹拒绝台词不执行；
    // 放行：睡觉/起来、回到右下角、退出桌宠。叫醒交给点击（戳它一下就醒）。
    const disturbing = action !== "sleep" && action !== "home" && action !== "hide" && action !== "eat";
    if (gameOn && action !== "eat") haltGame(); // 游戏运行中点其它菜单：先收场再执行
    if (disturbing && modeRef.current === "sleep") {
      closeMenu(); // 关菜单 + 独立窗复原尺寸 + 交还钩子
      say(SLEEP_REFUSE_TEXTS[Math.floor(Math.random() * SLEEP_REFUSE_TEXTS.length)] ?? "Zzz……", 2200);
      return;
    }
    closeMenu();
    if (action === "hello") {
      enter("react");
      playAnim(pick(skin.click), false);
      capReaction(3200);
      say("你好呀！", 2200);
    } else if (action === "whisper") {
      // 手动碎碎念：不等 42s 定时器，立刻说一句（语音开着就连声音一起）。
      const phrase = randomPhrase();
      enter("react");
      playAnim(pick(skin.whisper), false);
      say(phrase, 2400);
      speak(phrase);
    } else if (action === "play-anim" && anim !== undefined) {
      // 点播：完整播完所选动作（用户特意点的，不设时长上限），播完 settle 回待机。
      enter("react");
      playAnim(anim, false);
    } else if (action === "eat") {
      // 吃白饭小游戏开关：开演 / 收场（真玩法，不是播动画）。
      if (gameOn) { haltGame(); return; }
      startGame();
      return;
    } else if (action === "sleep") {
      toggleSleep();
    } else if (action === "home") {
      const pet = settingsRef.current;
      if (!pet) return;
      applyPos(defaultPetPosition(pet.size, petBounds()));
      savePosition(posRef.current.x, posRef.current.y);
      pushHitRect(false);
      if (modeRef.current !== "sleep") toIdle();
    } else if (action === "chat") {
      // 找小茉聊聊：内嵌同页事件直达；独立窗口跨窗发 Tauri 事件 + 唤起主窗（可能藏在托盘）。
      if (inline) {
        window.dispatchEvent(new CustomEvent("xiaomo:open-assistant"));
        return;
      }
      void openAssistantInMainWindow();
    } else if (action === "main") {
      void showMainWindow();
    } else if (action === "hide") {
      if (inline) {
        // 内嵌形态没有窗口可藏：走持久开关，PetHost 收到变更信号后收起。
        void settingsApi.saveSettings({ pet: { enabled: false } })
          .then(() => emitPetSettingsChanged())
          .catch(() => undefined);
        return;
      }
      void hidePetWindow();
    }
  };

  // 菜单开关与退场复原：必须在提前 return 之前定义——否则首次渲染 settings 未到时
  // 少调用这几个 hook，随后设置到达就会触发 React「Rendered more hooks」崩溃。
  const closeMenu = useCallback((): void => {
    // 统一收口：任何关闭路径都先撤掉软定时，避免退场后又触发一次关闭。
    if (menuLeaveTimerRef.current !== null) {
      window.clearTimeout(menuLeaveTimerRef.current);
      menuLeaveTimerRef.current = null;
    }
    menuEverEnteredRef.current = false;
    setMenu(false);
    setAnimOpen(false);
    setAnimCatOpen(null);
    setFlyoutPos(null);
    setAnimFlyoutPos(null);
    setMenuPos(null);
    // 扩窗/挪窗的复原交给退场结束的 effect：菜单还在淡出时就把窗缩回去会当场裁掉它。
    // 吃白饭进行中尺寸不动：游戏场还开着，复原交给 haltGame 的收场路径。
  }, [setMenu]);

  /**
   * 鼠标整体离开菜单树的软关闭（dsh-pet mount.ts 同款）：主菜单 + 两级飞出面板
   * 共用同一个 leaveTimer——任一面板 mouseleave 起 200ms 定时器，期间任一面板
   * mouseover（含面板间 4px 缝隙的重新进入）取消。到点才 closeMenu。
   * 面板 portal 到 body、主菜单在窗口里，不共享 DOM 容器，只能靠 ref 共享定时器。
   */
  const menuLeave = useCallback((): void => {
    if (!menuEverEnteredRef.current) return; // 还没进过菜单：鼠标本来就在宠物上，不能算「离开」
    if (menuLeaveTimerRef.current !== null) window.clearTimeout(menuLeaveTimerRef.current);
    menuLeaveTimerRef.current = window.setTimeout(() => {
      menuLeaveTimerRef.current = null;
      closeMenu();
    }, 200);
  }, [closeMenu]);
  const menuEnter = useCallback((): void => {
    menuEverEnteredRef.current = true;
    if (menuLeaveTimerRef.current !== null) {
      window.clearTimeout(menuLeaveTimerRef.current);
      menuLeaveTimerRef.current = null;
    }
  }, []);

  // 菜单退场播完再交还 hit（窗口尺寸恒定，没有缩窗/挪回）。吃白饭进行中 hit 由
  // startGame / haltGame 接管，这里不插手。
  useEffect(() => {
    if (inline || menuExit.visible) return;
    if (gameActiveRef.current) return;
    pushHitRect(false);
  }, [inline, menuExit.visible, pushHitRect]);

  // 卸载兜底：软定时器持有关闭回调，组件没了必须撤掉，否则空转一次 setState。
  useEffect(() => () => {
    if (menuLeaveTimerRef.current !== null) {
      window.clearTimeout(menuLeaveTimerRef.current);
      menuLeaveTimerRef.current = null;
    }
  }, []);

  // Esc 只由最上层菜单消费（捕获阶段），打开时焦点进菜单、关闭归还命中层。
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
      }
    };
    window.addEventListener("keydown", onKey, true);
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      window.removeEventListener("keydown", onKey, true);
      hitRef.current?.focus();
    };
  }, [menuOpen, closeMenu]);

  if (!settings) {
    return <div className="pet-root pet-loading" role="status">桌宠加载中…</div>;
  }
  if (!settings.enabled) {
    return <div className="pet-root pet-off" role="status">桌宠已关闭</div>;
  }

  // 原版大窗模型：宠物在窗口局部的锚点（余量中心），菜单/命中/渲染共用。
  const winBox = petWindowBox(settings.size);
  // 逻辑像素 → 页面 CSS 像素（DPR 与窗口缩放比不等时不是 1:1，见 cssPerLogical）。
  const css = cssPerLogical(metrics);
  // 菜单限高按「窗口 ∩ 屏幕」可见区，不按窗口高度：贴屏幕边缘时窗口一半在屏外，
  // 若按 100% 窗口高撑满，菜单底部会被 OS 裁掉（截图中「回到右下角/退出桌宠」消失）。
  // 对齐 dsh-pet mount.ts 的 maxHeight = clamp.h - 16，超出项在菜单内滚动。
  const layoutVis = inline
    ? { x0: 0, y0: 0, x1: window.innerWidth, y1: window.innerHeight }
    : windowVisibleRect(pos, settings.size, metrics);
  const menuMaxH = Math.max(120, Math.round(layoutVis.y1 - layoutVis.y0) - 16);

  // 两种形态统一：交互只挂在角色矩形命中层（.pet-hit）。整个窗口可交互时
  // （旧实现 stage inset:0），点角色头顶留白与透明边角也会触发反应；外壳钩子
  // 仍负责 OS 级点击穿透，命中层只保证页面自己不误触发。
  const interactiveProps = {
    role: "button",
    tabIndex: 0,
    "aria-label": "桌宠，点击互动，右键打开菜单",
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: onPointerUp,
    onClick: poke,
    // 双击没有手势语义（原版睡觉只在菜单里）：连点两下由 poke 的 300ms 去重挡成一次反应。
    onContextMenu,
    onKeyDown,
  } as const;

  /** 动作点播的分类行（一级面板）：hover 展开二级动画面板，叶子项 hover 收起子链。 */
  const animCatRows = (): JSX.Element => (
    <>
      {ANIM_CATS.map((cat) => (
        <button key={cat.label} type="button" role="menuitem"
          ref={(el) => { if (cat.label === animCatOpen) animCatBtnRef.current = el; }}
          onMouseEnter={() => setAnimCatOpen(cat.label)}
          onClick={() => setAnimCatOpen(cat.label)}>
          {cat.label} <span className="pet-menu-arrow">▸</span>
        </button>
      ))}
    </>
  );

  // 右键菜单：「动作 ▸」展开两级飞出面板（分类 → 动画名平铺右飞），两种形态共用；
  // 独立窗开菜单时临时扩窗+挪窗+反向平移补偿，面板 portal 到 body，不会被窗沿裁掉。
  // 叶子项 hover 收起二级动画面板链（原版同款：进入叶子即收掉已展开的子面板）。
  const leafEnter = (): void => { if (animCatOpen) setAnimCatOpen(null); };
  const menuItems = (
    <>
      <button type="button" role="menuitem" onMouseEnter={leafEnter} onClick={() => menuAction("hello")}>打个招呼</button>
      <button type="button" role="menuitem" onMouseEnter={leafEnter} onClick={() => menuAction("whisper")}>碎碎念</button>
      <button type="button" role="menuitem" onMouseEnter={leafEnter} onClick={() => menuAction("eat")}>{gameOn ? "不吃了" : "吃白饭"}</button>
      <button type="button" role="menuitem" onMouseEnter={leafEnter} onClick={() => menuAction("chat")}>找小茉聊聊</button>
      <button type="button" role="menuitem" onMouseEnter={leafEnter} onClick={() => menuAction("sleep")}>
        {mode === "sleep" ? "叫醒" : "睡觉"}
      </button>
      <button type="button" role="menuitem" ref={animBtnRef}
        aria-haspopup="menu" aria-expanded={animOpen}
        onMouseEnter={() => setAnimOpen(true)}
        onClick={() => setAnimOpen(true)}>
        动作 ▸
      </button>
      {!inline && <button type="button" role="menuitem" onMouseEnter={leafEnter} onClick={() => menuAction("main")}>显示主界面</button>}
      <button type="button" role="menuitem" onMouseEnter={leafEnter} onClick={() => menuAction("home")}>回到右下角</button>
      <button type="button" role="menuitem" onMouseEnter={leafEnter} onClick={() => menuAction("hide")}>退出桌宠</button>
    </>
  );

  /**
   * 动作点播的两级飞出面板（dsh-pet 式）：分类面板 → 动画名面板，都是平铺列表、向右飞出。
   * 两种形态都 portal 到 body——独立窗菜单期 .pet-root 带反向平移补偿，fixed 后代会被
   * 它变成包含块；portal 出去坐标才是真正的视口坐标。
   */
  const flyout = animOpen ? (
    <>
      {flyoutPos && createPortal(
        <div ref={catFlyoutRef} className="pet-menu pet-menu-flyout" role="menu" aria-label="动作分类"
          style={{ left: flyoutPos.left, top: flyoutPos.top, maxHeight: menuMaxH }}
          onMouseEnter={menuEnter} onMouseLeave={menuLeave}
          onClick={(e) => e.stopPropagation()}>
          {animCatRows()}
        </div>,
        document.body,
      )}
      {animCatOpen && animFlyoutPos && createPortal(
        <div ref={animFlyoutRef} className="pet-menu pet-menu-flyout" role="menu" aria-label="动画名"
          style={{ left: animFlyoutPos.left, top: animFlyoutPos.top, maxHeight: menuMaxH }}
          onMouseEnter={menuEnter} onMouseLeave={menuLeave}
          onClick={(e) => e.stopPropagation()}>
          {(ANIM_CATS.find((c) => c.label === animCatOpen)?.pool ?? []).map((name) => (
            <button key={name} type="button" role="menuitem"
              onClick={() => menuAction("play-anim", name)}>
              {animLabel(name)}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  ) : null;

  return (
    <div
      className={"pet-root" + (inline ? " is-inline" : " is-window") + (dragging ? " is-dragging" : "") + (settings.lockPosition ? " is-locked" : "")}
      data-state={mode}
      style={{
        // 独立窗的逻辑几何按窗口缩放比换算物理像素，页面 CSS 像素按 DPR 换算——
        // 体型/偏移都要乘 cssPerLogical 落到 CSS 像素，角色才会和窗口盒、命中盒、菜单对齐。
        "--pet-preferred-size": `${inline ? settings.size : settings.size * css}px`,
        "--pet-height-ratio": String(PET_HEIGHT_RATIO),
        "--pet-video-w": String(PET_VIDEO_STYLE.w),
        "--pet-video-left": String(PET_VIDEO_STYLE.left),
        "--pet-video-top": String(PET_VIDEO_STYLE.top),
        "--pet-char-top": String(PET_CHAR_TOP),
        "--pet-bubble-bottom": String(PET_BUBBLE_BOTTOM),
        "--pet-opacity": String((settings.opacity ?? 100) / 100),
        // 独立窗：本体锚在窗口内的余量中心（原版模型），CSS 用它定位 stage/hit/bubble。
        // 吃白饭游戏期窗口固定在场地原点，pos 是宠物在场地内的窗口局部 CSS 坐标，
        // 直接当偏移用（舞台/命中/气泡都跟着宠物在场地里移动）。
        ...(!inline ? {
          "--pet-offset-x": `${gameOn ? pos.x : winBox.offsetX * css}px`,
          "--pet-offset-y": `${gameOn ? pos.y : winBox.offsetY * css}px`,
        } : {}),
        // 内嵌形态：盒子就是体型大小，位置经 transform 落在视口内。
        ...(inline ? {
          width: `${settings.size}px`,
          height: `${Math.round(settings.size * PET_HEIGHT_RATIO)}px`,
          transform: `translate(${Math.round(pos.x)}px, ${Math.round(pos.y)}px)`,
        } : {}),
      } as unknown as CSSProperties}
    >
      {bubble && <div className="pet-bubble" role="status">{bubble}</div>}
      <div ref={stageRef} className="pet-stage">
        <PetMascot
          skin={skin}
          anim={anim}
          videoFailed={videoFailed}
          facing={facing === "right" ? "right" : "left"}
          onEnded={onAnimEnded}
          onError={() => setVideoFailed(true)}
        />
      </div>
      <div ref={hitRef} className="pet-hit" {...interactiveProps} />
      {menuExit.visible && (inline ? (
        // 内嵌形态的菜单背板要盖住整个主窗口：portal 到 body，避开 fixed 在
        // transform 祖先里被当包含块的坑（与全站浮层 portal 到 body 同一规矩）。
        createPortal(
          <div className="pet-menu-backdrop is-inline"
            data-closing={menuExit.closing ? "" : undefined}
            aria-hidden={menuExit.closing || undefined}
            onClick={closeMenu}
            onContextMenu={(e) => { e.preventDefault(); closeMenu(); }}>
            <div ref={menuRef} className="pet-menu is-inline" role="menu" aria-label="桌宠菜单"
              data-closing={menuExit.closing ? "" : undefined}
              aria-hidden={menuExit.closing || undefined}
              onAnimationEnd={menuExit.onAnimationEnd}
              onMouseEnter={menuEnter} onMouseLeave={menuLeave}
              style={{
                // JS 量测落点优先；量测前先贴宠物右侧兜底（不再写死角色中心 + translate(-50%,-50%)）。
                left: Math.round(menuPos?.left ?? pos.x + settings.size + 6),
                top: Math.round(menuPos?.top ?? pos.y),
                maxHeight: menuMaxH,
              }}
              onClick={(e) => e.stopPropagation()}>
              {menuItems}
            </div>
            {flyout}
          </div>,
          document.body,
        )
      ) : (
        // 独立窗主菜单 portal 到 body，与飞出面板同处窗口视口坐标；窗口尺寸恒定，
        // 菜单 clamp 在窗口内，锚点按宠物固定偏移算一次即可。
        createPortal(
          <div className="pet-menu-backdrop is-window"
            data-closing={menuExit.closing ? "" : undefined}
            aria-hidden={menuExit.closing || undefined}
            onClick={closeMenu}
            onContextMenu={(e) => { e.preventDefault(); closeMenu(); }}>
            <div ref={menuRef} className="pet-menu" role="menu" aria-label="桌宠菜单"
              data-closing={menuExit.closing ? "" : undefined}
              aria-hidden={menuExit.closing || undefined}
              onAnimationEnd={menuExit.onAnimationEnd}
              onMouseEnter={menuEnter} onMouseLeave={menuLeave}
              style={{
                left: Math.round(menuPos?.left ?? (winBox.offsetX + settings.size) * css + 6),
                top: Math.round(menuPos?.top ?? winBox.offsetY * css),
                maxHeight: menuMaxH,
              }}
              onClick={(e) => e.stopPropagation()}>
              {menuItems}
            </div>
            {flyout}
          </div>,
          document.body,
        )
      ))}
    </div>
  );
}
