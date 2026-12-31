/**
 * 单个课件/背景文件上限：150 MiB（157,286,400 字节）。
 * 前端上传前校验、服务端 `/api/assets` 的 bodyLimit、PDF/Word 预览与归档都读这一处；
 * 手机端 `features/participant/participant-course.js` 的视频下载上限需与此保持一致。
 */
export const maxAssetBytes = 150 * 1024 * 1024;

export type AssetKind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'ppt' | 'word' | 'html' | 'keynote';
export type AssetPurpose = 'course' | 'background';

/** 手机端可共享展示的课件类型（与 contracts/interaction.ts 的 ParticipantCourse.kind 一致）。 */
export type ParticipantCourseKind = 'image' | 'pdf' | 'word' | 'text' | 'video';

/** 不支持的课件（ppt/audio/html/keynote）返回 null，不能回退成 image 造成手机端误展示。 */
export function participantCourseKind(kind: AssetKind): ParticipantCourseKind | null {
  return kind === 'image' || kind === 'pdf' || kind === 'word' || kind === 'text' || kind === 'video' ? kind : null;
}

/** 课件备注上限：40 个字（按 Unicode 字符计数）。前端输入框与服务端校验共用此处。 */
export const maxAssetRemarkLength = 40;

/**
 * 备注只保留可读文本：控制字符（含换行、制表）折成空格、连续空白合并、去首尾空格。
 * 清空后即视为删除备注；超长校验由调用方按 maxAssetRemarkLength 判断。
 */
export function cleanAssetRemark(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function assetRemarkLength(remark: string): number {
  return [...remark].length;
}

export interface Asset {
  id: string;
  kind: AssetKind;
  purpose: AssetPurpose;
  name: string;
  mime: string;
  size: number;
  checksum: string;
  createdAt: string;
  available: boolean;
  /** 课件备注（谁的演讲文件 / 日程提示），挂在资产上跨场保留；空串表示未填写。 */
  remark?: string;
  removedFromList?: true;
}

// 可移除 = 任何课件用途的资产。此前按类型白名单（漏了 word/text），
// 导致 Word 课件既渲染不出、又没有移除按钮，成为永远挂在队列里的死文件。
// 前端按钮与服务端删除共用本函数，白名单一旦不全就是前后端同时卡死。
export function canRemoveCourse({ purpose }: Pick<Asset, 'purpose' | 'kind'>): boolean {
  return purpose === 'course';
}
