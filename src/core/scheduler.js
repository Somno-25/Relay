'use strict';
/**
 * 自动执行的时机判断。
 *
 * 抽成纯函数是因为这是整个程序里「最看不见」的一段逻辑：它在后台按分钟跑，
 * 出了问题往往几天后才发现（比如「每天一次」变成了「一开机就跑一次」）。
 * 放在 core 里，自检能直接按住时间轴验证。
 */

/** 定时模式下 every 的下限。UI 只给 15 分钟以上，这里防的是手改 json 写成 1 秒把磁盘拖死 */
const MIN_EVERY_SEC = 5;

function everyMsOf(node) {
  const raw = Number(node && node.run && node.run.every);
  // 没设或写了非法值 → 按 15 分钟；写了 1 秒这种也会被抬到下限
  if (!Number.isFinite(raw) || raw <= 0) return 900 * 1000;
  return Math.max(MIN_EVERY_SEC, raw) * 1000;
}

/**
 * 定时执行：满一个周期才跑。
 *
 * 第一次（还没上弦）只记下时间点、不跑 —— 否则每次打开应用都会立刻全量扫一遍，
 * 而「每 15 分钟」的语义不包含「现在马上」。
 *
 * @param {number|null} lastAt 上次记录的下次执行时间（内存里的，没有就是 null）
 * @returns {{ run: boolean, nextAt: number }}
 */
function decideInterval(node, lastAt, now) {
  const every = everyMsOf(node);
  if (!lastAt) return { run: false, nextAt: now + every };
  if (now < lastAt) return { run: false, nextAt: lastAt };
  // 用 now + every 而不是 lastAt + every：应用挂着没跑的那段时间不该累积成「补跑」
  return { run: true, nextAt: now + every };
}

/**
 * 跟随执行：每隔一个检查间隔看一次有没有新素材。
 * 第一次也直接查（用户刚设完就想看到效果），查完再排下一次。
 *
 * @param {number} interval 检查间隔（毫秒）
 */
function decideWatch(lastAt, now, interval) {
  if (now < lastAt) return { run: false, nextAt: lastAt };
  return { run: true, nextAt: now + interval };
}

module.exports = { decideInterval, decideWatch, everyMsOf, MIN_EVERY_SEC };
