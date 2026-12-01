/**
 * 流转执行
 *
 * 按支线触发一轮流转、待办统计的定时刷新。
 * （从旧的单文件 app.js 按职责拆出，逻辑未改动）
 */
'use strict';
/* ---------- 流转 ---------- */

/**
 * 全部末端各跑一遍。添加节点后的自动流转走这里：
 * 新节点接好后如果上游有积压，不用再手动点一次 ▶。
 */
async function run() {
  if (state.running) return;
  const leaves = state.flow.nodes.filter((n) => n.parentId && childrenOf(n.id).length === 0);
  for (const leaf of leaves) {
    if (state.running) break;
    const out = await runBranch(leaf.id);
    if (out && out.cancelled) break;
  }
}

/**
 * 跑一条支线。leafId 是那条线末端的节点，引擎只执行通往它的那几段，
 * 兄弟分支不会被顺带跑掉。
 */
/**
 * 把一轮进度画到底部。速度用字节增量 / 时间差的 EMA 平滑：
 * 逐帧速度抖得厉害，而「跳过」阶段字节会突增，不平滑的话会飙出天文数字。
 */
let runStats = null;

function renderRun(p) {
  if (!p || p.phase === 'done') {
    runStats = null;
    return;
  }
  showRun(true);
  $('runBranch').textContent = p.from + ' → ' + p.to;

  // 上传先算哈希再传：哈希阶段按个数走，没有字节流，不显示速度
  if (p.phase === 'hash') {
    $('runCount').textContent = '校验 ' + p.index + '/' + p.total;
    $('runFile').textContent = p.current || '';
    $('runSpeed').textContent = '';
    $('runBytes').textContent = '';
    $('runEta').textContent = '';
    setBar(p.total ? p.index / p.total : 0);
    return;
  }

  $('runCount').textContent = p.phase === 'upload'
    ? '上传 ' + p.index + '/' + p.total
    : p.index + '/' + p.total;
  $('runFile').textContent = p.current || '';

  const now = performance.now();
  if (p.bytesTotal && p.phase !== 'skip') {
    if (runStats && p.bytesDone > runStats.bytes) {
      const dt = (now - runStats.t) / 1000;
      if (dt > 0.05) {
        const inst = (p.bytesDone - runStats.bytes) / dt;
        runStats.ema = runStats.ema ? runStats.ema * 0.65 + inst * 0.35 : inst;
      }
    }
    runStats = { t: now, bytes: p.bytesDone, ema: runStats ? runStats.ema : 0 };
  }

  if (runStats && runStats.ema > 0 && p.bytesTotal) {
    $('runSpeed').textContent = fmtBytes(runStats.ema) + '/s';
    $('runBytes').textContent = '已传 ' + fmtBytes(p.bytesDone) + ' / ' + fmtBytes(p.bytesTotal);
    const remain = (p.bytesTotal - p.bytesDone) / runStats.ema;
    $('runEta').textContent = remain > 3 ? '剩余约 ' + fmtDuration(remain) : '即将完成';
  } else {
    $('runSpeed').textContent = '';
    $('runBytes').textContent = p.bytesTotal
      ? '已传 ' + fmtBytes(p.bytesDone) + ' / ' + fmtBytes(p.bytesTotal)
      : '';
    $('runEta').textContent = '';
  }

  setBar(p.bytesTotal ? p.bytesDone / p.bytesTotal : 0);
}

async function runBranch(leafId) {
  if (state.running) return { skipped: true };
  const leaf = nodeById(leafId);
  if (!leaf) return { skipped: true };

  state.running = true;
  runStats = null;
  $('barFill').className = 'fill';
  showRun(true);
  setBar(0);

  try {
    const res = await window.api.runFlow({ flow: state.flow, onlyTo: leafId });

    if (res.error) {
      showRun(false);
      setStatus(res.error, 'bad');
      return { error: res.error };
    }

    const { okCount, failCount, bytes, uploadedCount, duplicatedCount, copiedCount } = res;
    const head = `「${leaf.name}」`;
    // 停止单独说清楚：这不是失败，已经写完的文件也都有效
    if (res.cancelled) {
      showRun(false);
      const parts = [];
      if (copiedCount) parts.push(`已流转 ${copiedCount} 个（${fmtBytes(bytes)}）`);
      if (uploadedCount) parts.push(`已上传 ${uploadedCount} 个`);
      setStatus(`${head}已停止${parts.length ? '，' + parts.join('，') : '，没有新流转'}`, '');
      return { cancelled: true };
    }
    if (failCount) {
      showRun(false);
      setStatus(`${head}完成，${failCount} 个失败（校验没过、落点重名或上传被拒）`, 'bad');
    } else if (okCount) {
      showRun(false);
      const parts = [];
      if (copiedCount) parts.push(`流转 ${copiedCount} 个文件（${fmtBytes(bytes)}）`);
      if (uploadedCount) parts.push(`上传 ${uploadedCount} 个到图库`);
      if (duplicatedCount) parts.push(`图库已有 ${duplicatedCount} 个`);
      setStatus(head + parts.join('，'), 'ok');
    } else if (duplicatedCount) {
      showRun(false);
      setStatus(`${head}图库已经全部有了，跳过 ${duplicatedCount} 个`, '');
    } else {
      showRun(false);
      setStatus(`${head}没有需要流转的新素材`, '');
    }
    return { cancelled: false };
  } catch (err) {
    setStatus(`出错：${err.message}`, 'bad');
    showRun(false);
    return { error: err.message };
  } finally {
    state.running = false;
    await refresh();
  }
}
