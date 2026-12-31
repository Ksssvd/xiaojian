// 访客占用主人硬盘的统一检查：上传、转码都先在这里占位，正在写的也算进去，合起来不会越过给主人留的空间
import fs from 'node:fs';
import { WORKSPACE } from './state.js';

const GB = 1024 ** 3;
/** 演示链接访客上传的上限：单个文件、所有上传加起来、至少给主人的硬盘留多少。主人自己不受限 */
export const GUEST_UPLOAD = { file: GB / 2, total: 3 * GB, spare: 5 * GB, idle: 30_000 };

let writing = 0; // 已经答应、还没写完的
/** 再写 n 字节够不够 */
export function hasRoom(n = 0) {
  const disk = fs.statfsSync(WORKSPACE);
  return disk.bavail * disk.bsize - writing - n >= GUEST_UPLOAD.spare;
}
/** 占住 n 字节，返回用完时调用的函数；不够返回 null */
export function takeRoom(n) {
  if (!hasRoom(n)) return null;
  writing += n;
  return () => { writing -= n; };
}
