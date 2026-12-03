import type { ListType } from '@/server/src/types';

/** 未視聴リストの登録対象（一覧の種類と ID）。一覧のページの URL で決まる */
export interface SyncTarget {
  type: ListType;
  id: string;
}

const PATTERNS: [ListType, RegExp][] = [
  ['mylist', /^\/user\/\d+\/mylist\/(\d+)\/?$/],
  ['series', /^\/user\/\d+\/series\/(\d+)\/?$/],
  ['user', /^\/user\/(\d+)\/video\/?$/],
];

/** 一覧のページの pathname から登録の種類と ID を取る。それ以外は `undefined` */
export function syncTargetOf(pathname: string): SyncTarget | undefined {
  for (const [type, pattern] of PATTERNS) {
    const id = pattern.exec(pathname)?.[1];
    if (id) return { type, id };
  }
  return undefined;
}
