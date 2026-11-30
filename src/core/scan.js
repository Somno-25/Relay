'use strict';
/**
 * 素材的类型表和拍摄时间。
 * 目录遍历在 flow.js 的 collect() 里，引擎只走那一条路。
 * 日期一律取 EXIF 的拍摄时间，取不到才退回文件修改时间——
 * 因为拷卡会改 mtime，而 EXIF 不会，它是唯一可信的时间来源。
 */
const path = require('path');
const exifr = require('exifr');

/* 唯一一份扩展名表。以前 scan.js 和 flow.js 各写一份，scan.js 那份漏了 tif/tiff */
const PHOTO_EXT = new Set(['.nef', '.nrw', '.nrf', '.arw', '.cr2', '.cr3', '.dng', '.raf', '.orf', '.rw2', '.jpg', '.jpeg', '.heif', '.hif', '.tif', '.tiff']);
const VIDEO_EXT = new Set(['.mov', '.mp4', '.m4v', '.mxf', '.avi', '.mts', '.m2ts']);

function kindOf(name) {
  const ext = path.extname(name).toLowerCase();
  if (PHOTO_EXT.has(ext)) return 'photo';
  if (VIDEO_EXT.has(ext)) return 'video';
  return null;
}

function ymd(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** 读拍摄时间，失败退回 mtime */
async function shootDate(file, stat) {
  try {
    const tags = await exifr.parse(file, { pick: ['DateTimeOriginal', 'CreateDate'] });
    const d = tags && (tags.DateTimeOriginal || tags.CreateDate);
    if (d instanceof Date && !isNaN(d)) return d;
  } catch {
    /* 忽略：不是所有格式都能解析 */
  }
  return stat.mtime;
}

module.exports = { kindOf, ymd, shootDate, PHOTO_EXT, VIDEO_EXT };
