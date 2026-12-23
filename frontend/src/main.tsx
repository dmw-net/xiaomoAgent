import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import PetApp from "./features/pet/PetApp";
import { bodyToWindowPos, petWindowBox } from "./features/pet/petAssets";
import { settingsApi } from "./api";
import { refreshPetDesktopMetrics, showPetWindow } from "./lib/pet-window";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { watchKeyboard } from "./lib/keyboard";
import { startNativeWindowThemeSync } from "./lib/window-theme";
import { startWallpaperLayer } from "./lib/wallpaper";
import { migrateAppearancePrefs } from "./lib/ui-prefs";
import "./styles/theme.css";
import "./styles/foundation.css";
import "./styles/components.css";
import "./styles/experience.css";
import "./styles/tools.css";
import "./styles/pet.css";

// 桌宠是独立透明窗口：不跑主界面的主题/壁纸/快捷键初始化，避免把壁纸铺进宠物层。
const isPetWindow = location.hash.startsWith("#/pet");
if (isPetWindow) {
  // 首帧前就把 body 标成宠物层，避免 WebView 先用白底闪一下。
  document.body.dataset.pet = "1";
  // 兜底：引导脚本已按 #/pet 跳过壁纸，这里再清一次残留的壁纸层与玻璃属性，
  // 保证宠物窗任何加载路径下都保持透明（壁纸不能铺进宠物层）。
  document.getElementById("wp-layer")?.remove();
  const petRoot = document.documentElement;
  petRoot.removeAttribute("data-wallpaper");
  petRoot.removeAttribute("data-glass");
  petRoot.style.removeProperty("--wp-tint");
  for (const name of ["--wp-glass-wash", "--wp-glass-chrome", "--wp-glass-card", "--wp-glass-modal"]) {
    petRoot.style.removeProperty(name);
  }
}
if (!isPetWindow) {
  migrateAppearancePrefs();
  watchKeyboard();
  startNativeWindowThemeSync();
  startWallpaperLayer();

  // 主界面起来后按设置召唤桌宠；桌宠窗口自己不重复拉这一趟。
  // 「桌面端内」形态不开外壳窗口：App 里的 PetHost 会挂内嵌浮层。
  void settingsApi.fetchSettings().then(async (snap) => {
    const pet = snap.pet;
    if (!pet?.enabled || pet.displayMode === "in-app") return;
    const size = pet.size;
    // 原版大窗模型：窗口 = 本体 + 四边余量，恒定尺寸；存档 x/y 仍是本体屏幕位置。
    const box = petWindowBox(size);
    // 逻辑屏幕尺寸必须走原生上报（与存档 x/y、Tauri LogicalPosition 同空间）。
    // window.screen.width/height 是 CSS 像素（物理 / DPR），本机 DPR≈1.995 而窗口缩放
    // 1.75：直接拿来钳位会把存档坐标按缩小 14% 的屏幕裁，桌宠被卡在离右下角一截的位置。
    const metrics = await refreshPetDesktopMetrics();
    const screenWidth = metrics.screenWidth;
    const screenHeight = metrics.screenHeight;
    // 存档位置可能来自上次连接的大屏/旧分辨率：不钳就直接下发到屏外，
    // 窗口开在屏幕外页面不渲染（看着像「没召唤出来」），而页面侧的自愈要等
    // 页面加载完才跑——救不了启动时就在屏外的窗。召唤前先按当前屏幕钳一次，
    // 与 PetView.reconcileFromServer 的 clampPosition 同一口径（按本体盒钳）。
    const savedX = typeof pet.x === "number" ? pet.x : screenWidth - box.bodyW;
    const savedY = typeof pet.y === "number" ? pet.y : screenHeight - box.bodyH;
    const bodyX = Math.min(Math.max(0, savedX), Math.max(0, screenWidth - box.bodyW));
    const bodyY = Math.min(Math.max(0, savedY), Math.max(0, screenHeight - box.bodyH));
    const win = bodyToWindowPos({ x: bodyX, y: bodyY }, size);
    void showPetWindow({
      url: location.origin + "/#/pet",
      x: win.x,
      y: win.y,
      width: box.w,
      height: box.h,
      alwaysOnTop: pet.alwaysOnTop,
    }).then((r) => {
      if (!r.ok) console.warn("[pet] 召唤桌宠窗口失败：", r.error);
    }).catch(() => undefined);
  }).catch(() => undefined);
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      {isPetWindow ? <PetApp /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>,
);
