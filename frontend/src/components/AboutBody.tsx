import ExtLink from "./ExtLink";
import UpdatePanel from "./UpdatePanel";

/** 关于小茉的正文：桌面「更多 → 关于小茉」弹窗与设置页「关于」标签共用这一份。 */
export default function AboutBody(): JSX.Element {
  // 更新器只存在于外壳里；浏览器里这一块整块不出现（不是禁着灰，是不给假入口）。
  const inShell = "__TAURI_INTERNALS__" in window;
  return (
    <>
      <div className="about-head">
        <img className="about-mark" src="/icon.png" alt="小茉" width="52" height="52" />
        <div className="about-id">
          <div className="about-name">小茉 <span className="about-ver">v{__APP_VERSION__}</span></div>
          <div className="about-line">本地运行的陪伴型 AI 助手：支持长期记忆、主动提醒、多角色对话与语音、图片等能力。</div>
        </div>
      </div>
      <div className="about-dev">
        开发者：<ExtLink href="https://github.com/dmw-net">dmw-net</ExtLink>
        <span className="about-dev-sep">·</span>
        建议与问题反馈：<ExtLink href="https://github.com/dmw-net/xiaomoAgent/issues">去反馈</ExtLink>
      </div>
      {inShell && <UpdatePanel />}
      <div className="about-legal">
        <div><b>免责声明</b>　回复均由 AI 生成，可能存在不准确之处，仅供参考，不构成医疗、法律、金融等专业建议；重要决定请以专业意见为准。</div>
        <div><b>合规使用</b>　本应用仅供个人学习与生活使用。请遵守相关法律法规，勿输入或传播违法违规、侵害他人权益的内容；请勿将应用用于冒充真人或误导他人的场景。</div>
        <div><b>数据说明</b>　对话、记忆与设置全部保存在你自己的设备上，开发者不收集、不上传你的任何数据；你接入的模型服务商按其自身条款处理请求内容。</div>
      </div>
    </>
  );
}
