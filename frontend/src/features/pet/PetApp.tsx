import { useEffect } from "react";
import { notifyPetPageLoaded } from "../../lib/pet-window";
import PetView from "./PetView";

/** 桌宠窗口的根：不挂主应用外壳，只渲染透明宠物层。 */
export default function PetApp(): JSX.Element {
  // 页面就绪信号：壳层的兜底导航与看门狗靠它分辨「页面真的加载了」还是
  // 「空白/被反复重载」——url() 不足以证明文档已加载，壳层自己判断不了。
  // 信号断了壳会销毁重建窗口（见 pet_window_show 的看门狗）。
  useEffect(() => {
    void notifyPetPageLoaded();
  }, []);
  return <PetView />;
}

