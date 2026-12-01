'use strict';
/**
 * 卡识别。
 * 判定一张卡只看一个事实：根目录下有没有 DCIM —— 相机写的卡一定有。
 * 盘符轮询而不是 Windows 设备事件，因为后者在 Node 里不可用，
 * 而 stat 20 多个盘符的 DCIM 目录开销近乎为零。
 */
const fs = require('fs');
const { execFile } = require('child_process');

const LETTERS = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const SERIAL_RE = /([0-9A-F]{4}-[0-9A-F]{4})/i;

function hasDcim(letter) {
  try {
    return fs.statSync(`${letter}:\\DCIM`).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 返回当前插着的卡盘符，例如 ['E:']
 *
 * 必须异步 + 并行。盘符表里有 NAS 映射（断开或休眠时 stat 会阻塞好几秒），
 * 用 statSync 串行扫 23 个盘符会把主进程整个卡住——窗口迟迟不显示、
 * 托盘菜单点了没反应，就是被这里堵的。
 */
async function findCards() {
  // 开发调试：PHOTOCOPY_MOCK 指向一个含 DCIM 的假卡目录
  if (process.env.PHOTOCOPY_MOCK) return ['MOCK:'];

  const hits = await Promise.all(LETTERS.map(async (letter) => {
    try {
      const st = await fs.promises.stat(`${letter}:\\DCIM`);
      return st.isDirectory() ? `${letter}:` : null;
    } catch {
      return null;
    }
  }));
  return hits.filter(Boolean);
}

/** 卷序列号。用来认出「同一张卡」，防止重复导入。 */
function volumeSerial(drive) {
  return new Promise((resolve) => {
    const m = /^([A-Za-z])/.exec(String(drive || '').trim());
    if (!m) return resolve('');
    // vol 是 cmd.exe 内置命令（不是独立 exe），必须通过 cmd /d /c 调用且盘符需带冒号
    execFile('cmd.exe', ['/d', '/c', 'vol', `${m[1]}:`], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve('');
      const hit = String(stdout).match(SERIAL_RE);
      resolve(hit ? hit[1].toUpperCase() : '');
    });
  });
}

module.exports = { findCards, hasDcim, volumeSerial, LETTERS };
