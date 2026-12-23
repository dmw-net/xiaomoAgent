// 更新下载速度计回归：滑窗口径、样本不足不出数、停顿恢复不拿旧样本摊薄。
import assert from "node:assert/strict";
import { createSpeedMeter } from "../frontend/src/lib/check-update.ts";

const near = (a, b, tol) => a !== null && Math.abs(a - b) <= tol;

// 1) 样本跨度不足 250ms 不出数：首块到达时 dt≈0，不能算出一个天量速度
let m = createSpeedMeter();
assert.equal(m(0, 0), null, "单个样本不该出速度");
assert.equal(m(1_000_000, 100), null, "跨度 100ms 不该出速度");
assert.ok(near(m(2_000_000, 300), 2_000_000 / 0.3, 1000), "跨度 300ms、2MB → 应算出 ≈6.67MB/s");

// 2) 稳态：每 200ms 2MB = 10MB/s
m = createSpeedMeter();
let speed = null;
for (let i = 0; i <= 10; i++) speed = m(i * 2_000_000, i * 200);
assert.ok(near(speed, 10_000_000, 300_000), `稳态速度应≈10MB/s，实际 ${speed}`);

// 3) 停顿 3 秒：旧样本全部挤出窗口，恢复后要重新积累样本，不拿旧样本摊薄
m = createSpeedMeter();
m(0, 0); m(1_000_000, 200); m(2_000_000, 400);
assert.equal(m(3_000_000, 3400), null, "停顿后的第一块不该出速度");
assert.equal(m(4_000_000, 3600), null, "恢复后跨度仍不足 250ms");
const resumed = m(5_000_000, 3800);
assert.ok(near(resumed, 5_000_000, 200_000), `恢复后应≈5MB/s，实际 ${resumed}`);

// 4) 只看最近 2 秒：先慢（1MB/s）后快（10MB/s），速度跟着窗口走
m = createSpeedMeter();
for (let i = 0; i <= 10; i++) m(i * 200_000, i * 200);
speed = null;
for (let i = 11; i <= 22; i++) speed = m(2_000_000 + (i - 10) * 2_000_000, i * 200);
assert.ok(near(speed, 10_000_000, 300_000), `窗口应只反映最近 2 秒的高速，实际 ${speed}`);

console.log("更新下载速度计回归：全部通过");
