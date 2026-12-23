import { useEffect, useRef } from "react";
import { AlertTriangle, Check, Download, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import ExtLink from "./ExtLink";
import {
  runUpdateCheck, runUpdateInstall, setUpdateFolded, useUpdatePhase, type UpdatePhase,
} from "../lib/updateStore";

const RELEASES_URL = "https://github.com/dmw-net/xiaomoAgent/releases";

type NoteLine = { kind: "head" | "item" | "text"; text: string };

/** 行内 Markdown 只剥标记不排版：更新说明是读的，不是渲染的。 */
function stripInline(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

/** 更新说明是 Markdown：只认标题 / 列表项 / 段落三档，其余行归段落。 */
function parseNotes(raw: string): NoteLine[] {
  const out: NoteLine[] = [];
  const push = (kind: NoteLine["kind"], text: string): void => {
    const clean = stripInline(text);
    if (clean !== "") out.push({ kind, text: clean });
  };
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (/^([-*_])\1{2,}$/.test(line)) continue;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) { push("head", heading[1] ?? ""); continue; }
    const item = /^(?:[-*+•]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) { push("item", item[1] ?? ""); continue; }
    push("text", line);
  }
  return out;
}

/** 发布日期：拿不到或不是合法时间就不显示，不摆一个「Invalid Date」。 */
function formatDate(iso: string): string {
  if (iso === "") return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** 字节量：下载包从几百 KB 到几百 MB 都有，按量级换单位，不写死 MB。 */
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatSpeed(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

type HeadView = {
  tone: "" | "accent" | "danger";
  icon: JSX.Element;
  iconTone: "" | "ok" | "accent" | "danger";
  title: JSX.Element | string;
  sub: string;
  err?: boolean;
};

function headOf(p: UpdatePhase): HeadView {
  switch (p.s) {
    case "idle":
      return { tone: "", icon: <RefreshCw size={15} strokeWidth={1.9} />, iconTone: "", title: "应用更新", sub: `当前版本 v${__APP_VERSION__} · 检查是否有新版本` };
    case "checking":
      return { tone: "", icon: <Loader2 size={15} strokeWidth={1.9} className="spin" />, iconTone: "", title: "正在检查更新…", sub: "正在连接更新服务器" };
    case "current":
      return { tone: "", icon: <Check size={15} strokeWidth={2.2} />, iconTone: "ok", title: "已是最新版本", sub: `当前版本 v${__APP_VERSION__}` };
    case "available": {
      const date = formatDate(p.date);
      return {
        tone: "accent",
        icon: <Download size={15} strokeWidth={1.9} />,
        iconTone: "accent",
        title: <>发现新版本 <em>v{p.version}</em></>,
        sub: `当前 v${__APP_VERSION__}${date === "" ? "" : ` · 发布于 ${date}`}`,
      };
    }
    case "downloading":
      return { tone: "accent", icon: <Loader2 size={15} strokeWidth={1.9} className="spin" />, iconTone: "accent", title: `正在下载 v${p.version}`, sub: "下载完成后自动安装并重启" };
    case "installing":
      return { tone: "accent", icon: <Loader2 size={15} strokeWidth={1.9} className="spin" />, iconTone: "accent", title: "正在安装更新", sub: "安装程序即将启动，小茉会重新打开" };
    case "launched":
      return { tone: "accent", icon: <Check size={15} strokeWidth={2.2} />, iconTone: "ok", title: "安装程序已启动", sub: "小茉马上重新打开，请稍候…" };
    case "error":
      return {
        tone: "danger",
        icon: <AlertTriangle size={15} strokeWidth={1.9} />,
        iconTone: "danger",
        title: p.from === "check" ? "检查更新失败" : "更新失败",
        sub: p.text,
        err: true,
      };
  }
}

/**
 * 应用更新卡：关于弹窗与设置页「关于」共用。
 * 只在桌面外壳里出现（由 AboutBody 判壳后挂载），浏览器里没有可安装的东西。
 */
export default function UpdatePanel(): JSX.Element {
  const phase = useUpdatePhase();
  const cardRef = useRef<HTMLElement | null>(null);

  // 下载/安装阶段动作按钮让位给进度条：把焦点交给卡片本身，
  // 键盘用户不会在按钮卸载后掉回页面顶端。
  const busy = phase.s === "downloading" || phase.s === "installing" || phase.s === "launched";
  useEffect(() => {
    if (busy) cardRef.current?.focus();
  }, [busy]);

  const view = headOf(phase);
  const notes = phase.s === "available" && !phase.folded ? parseNotes(phase.notes) : [];
  const percent = phase.s === "downloading" ? phase.percent
    : phase.s === "installing" ? 100 : null;
  const indeterminate = phase.s === "downloading" && phase.percent === null;
  const speedText = phase.s === "downloading" && phase.speed !== null && phase.speed > 0 ? formatSpeed(phase.speed) : "";
  const showMeta = phase.s === "downloading" && (phase.bytes > 0 || phase.total !== null);
  const progressText = phase.s === "installing" ? "正在安装"
    : indeterminate ? (speedText === "" ? "下载中" : `下载中，${speedText}`)
    : `${percent}%${speedText === "" ? "" : `，${speedText}`}`;

  const actions = (() => {
    switch (phase.s) {
      case "idle":
        return <button type="button" className="btn sm" onClick={() => void runUpdateCheck()}>检查更新</button>;
      case "checking":
        return <button type="button" className="btn sm" disabled>检查中…</button>;
      case "current":
        return (
          <button type="button" className="btn sm" onClick={() => void runUpdateCheck()}>
            <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />重新检查
          </button>
        );
      case "available":
        return (
          <>
            <button type="button" className="btn sm" onClick={() => setUpdateFolded(!phase.folded)}>
              {phase.folded ? "查看更新内容" : "稍后"}
            </button>
            <button type="button" className="primary sm" onClick={() => void runUpdateInstall(phase.version)}>立即更新</button>
          </>
        );
      case "error":
        return (
          <>
            <button type="button" className={phase.from === "check" ? "primary sm" : "btn sm"} onClick={() => void runUpdateCheck()}>
              {phase.from === "check" ? "重试" : "重新检查"}
            </button>
            <ExtLink href={RELEASES_URL} className="up-link">
              <>
                <span>去发布页下载</span>
                <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />
              </>
            </ExtLink>
          </>
        );
      default:
        return null;
    }
  })();

  return (
    <section ref={cardRef} tabIndex={-1} aria-label="应用更新"
      className={"up-card" + (view.tone === "" ? "" : ` tone-${view.tone}`)}>
      <div className="up-head">
        <span className={"up-ico" + (view.iconTone === "" ? "" : ` ${view.iconTone}`)} aria-hidden="true">{view.icon}</span>
        <div className="up-headtext" role="status" aria-live="polite">
          <b className="up-title">{view.title}</b>
          <span className={"up-sub" + (view.err ? " err" : "")}>{view.sub}</span>
        </div>
        {phase.s === "downloading" && (
          <span className="up-pct" aria-hidden="true">{phase.percent === null ? "…" : `${phase.percent}%`}</span>
        )}
      </div>

      {phase.s === "available" && !phase.folded && (
        <div className="up-notes">
          {notes.length > 0 ? notes.map((n, i) => (
            <div key={i} className={n.kind === "head" ? "up-note-head" : n.kind === "item" ? "up-note-item" : "up-note-p"}>
              {n.text}
            </div>
          )) : (
            <div className="up-note-p">新版本包含问题修复与体验改进，建议更新。</div>
          )}
        </div>
      )}

      {percent !== null && (
        <div className={"up-progress" + (indeterminate ? " indeterminate" : "")} role="progressbar"
          aria-label="下载进度" aria-valuemin={0} aria-valuemax={100}
          aria-valuenow={indeterminate ? undefined : percent}
          aria-valuetext={progressText}>
          <i style={indeterminate ? undefined : { width: `${percent}%` }} />
        </div>
      )}

      {showMeta && phase.s === "downloading" && (
        <div className="up-progress-meta">
          <span>
            已下载 {formatBytes(phase.bytes)}
            {phase.total !== null ? ` / ${formatBytes(phase.total)}` : ""}
          </span>
          {speedText !== "" && <span className="up-speed">{speedText}</span>}
        </div>
      )}

      {actions !== null && <div className="up-actions">{actions}</div>}
    </section>
  );
}
