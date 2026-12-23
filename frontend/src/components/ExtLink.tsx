import { useState, type ReactNode } from "react";
import { openExternal } from "../lib/open-external";

/**
 * 外壳里 <a target="_blank"> 点了没反应，外链统一走这里（见 open-external.ts）。
 * 打开失败时把原因和原始地址摊在这一行下面——不然用户看到的就是「点了没反应」，连该怪谁都不知道。
 */
export default function ExtLink({ href, children, className }: {
  href: string;
  children: ReactNode;
  className?: string;
}): JSX.Element {
  const [note, setNote] = useState("");
  const open = async (): Promise<void> => {
    setNote("");
    const r = await openExternal(href);
    if (r.ok) return;
    // 复制只在真成功时才说「已复制」——剪贴板本身也可能不可用。
    let copied = false;
    try {
      await navigator.clipboard.writeText(href);
      copied = true;
    } catch {
      copied = false;
    }
    setNote(`${r.error} · ${copied ? "链接已复制到剪贴板：" : "请手动打开："}${href}`);
  };
  return (
    <>
      <a href={href} target="_blank" rel="noreferrer" className={className}
        onClick={(e) => { e.preventDefault(); void open(); }}>{children}</a>
      {note !== "" && <span className="about-link-note">{note}</span>}
    </>
  );
}
