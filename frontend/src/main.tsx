import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import PetApp from "./features/pet/PetApp";
import { PET_HEIGHT_RATIO } from "./features/pet/petAssets";
import { settingsApi } from "./api";
import { showPetWindow } from "./lib/pet-window";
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
}
if (!isPetWindow) {
  migrateAppearancePrefs();
  watchKeyboard();
  startNativeWindowThemeSync();
  startWallpaperLayer();

  // 主界面起来后按设置召唤桌宠；桌宠窗口自己不重复拉这一趟。
  // 「桌面端内」形态不开外壳窗口：App 里的 PetHost 会挂内嵌浮层。
  void settingsApi.fetchSettings().then((snap) => {
    const pet = snap.pet;
    if (!pet?.enabled || pet.displayMode === "in-app") return;
    const size = pet.size;
    const height = Math.round(size * PET_HEIGHT_RATIO);
    // screen.width/Height 与 PetView.screenSize() 同口径（整屏逻辑像素 DIP，与
    // LogicalPosition 同单位，别除 dpr）。availWidth/Height 会扣掉任务栏，和
    // PetView 的整屏口径打架：默认位按工作区算、活动边界按整屏算，桌宠会贴边越界。
    const screenWidth = window.screen?.width || window.innerWidth || 1920;
    const screenHeight = window.screen?.height || window.innerHeight || 1080;
    // 存档位置可能来自上次连接的大屏/旧分辨率：不钳就直接下发到屏外，
    // 窗口开在屏幕外页面不渲染（看着像「没召唤出来」），而页面侧的自愈要等
    // 页面加载完才跑——救不了启动时就在屏外的窗。召唤前先按当前屏幕钳一次，
    // 与 PetView.reconcileFromServer 的 clampPosition 同一口径。
    const savedX = typeof pet.x === "number" ? pet.x : screenWidth - size - 24;
    const savedY = typeof pet.y === "number" ? pet.y : screenHeight - height - 24;
    const x = Math.min(Math.max(12, savedX), Math.max(12, screenWidth - size));
    const y = Math.min(Math.max(12, savedY), Math.max(12, screenHeight - height));
    void showPetWindow({
      url: location.origin + "/#/pet",
      x,
      y,
      width: size,
      height,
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
