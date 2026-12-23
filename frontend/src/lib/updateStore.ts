import { useSyncExternalStore } from "react";
import { checkForUpdate, installUpdate, type UpdateProgress } from "./check-update";

/**
 * 升级流程的完整状态：检查 → 最新 / 发现新版本 → 下载 → 安装 → 重启。
 *
 * 状态放在模块级而不是组件 state：关于弹窗关掉再打开、设置页「关于」与弹窗同时在场时，
 * 进度与「已是最新」都不该丢或各说各话；下载中途关掉弹窗，下载仍在后台继续，重开即接上。
 */
export type UpdatePhase =
  | { s: "idle" }
  | { s: "checking" }
  | { s: "current" }
  | { s: "available"; version: string; notes: string; date: string; folded: boolean }
  | { s: "downloading"; version: string; percent: number | null; bytes: number; total: number | null; speed: number | null }
  | { s: "installing"; version: string }
  | { s: "launched"; version: string }
  | { s: "error"; from: "check" | "install"; text: string };

let phase: UpdatePhase = { s: "idle" };
const listeners = new Set<() => void>();

function set(next: UpdatePhase): void {
  phase = next;
  for (const fn of listeners) fn();
}

function busy(p: UpdatePhase): boolean {
  return p.s === "checking" || p.s === "downloading" || p.s === "installing" || p.s === "launched";
}

export function subscribeUpdate(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function getUpdatePhase(): UpdatePhase {
  return phase;
}

/** 组件侧订阅入口：快照是不可变对象，状态不变时引用稳定。 */
export function useUpdatePhase(): UpdatePhase {
  return useSyncExternalStore(subscribeUpdate, getUpdatePhase, getUpdatePhase);
}

export async function runUpdateCheck(): Promise<void> {
  if (busy(phase)) return;
  set({ s: "checking" });
  const r = await checkForUpdate();
  if (r.kind === "current") set({ s: "current" });
  else if (r.kind === "available") {
    set({ s: "available", version: r.version, notes: r.notes, date: r.date, folded: false });
  } else set({ s: "error", from: "check", text: r.error });
}

export async function runUpdateInstall(version: string): Promise<void> {
  if (busy(phase)) return;
  set({ s: "downloading", version, percent: null, bytes: 0, total: null, speed: null });
  const r = await installUpdate((p: UpdateProgress) => {
    if (p.kind === "installing") set({ s: "installing", version });
    else set({ s: "downloading", version, percent: p.percent, bytes: p.bytes, total: p.total, speed: p.speed });
  });
  if (r.kind === "launched") set({ s: "launched", version });
  else set({ s: "error", from: "install", text: r.error });
}

/** 「稍后 / 查看更新内容」只折叠更新说明，不丢版本信息。 */
export function setUpdateFolded(folded: boolean): void {
  if (phase.s !== "available") return;
  set({ ...phase, folded });
}
