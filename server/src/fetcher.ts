// 一覧の取得。取得は 1 つずつ行う。待ち行列は「今すぐ取得」を先にする。
import type { Db } from "./db.ts";
import type { Logger } from "./log.ts";
import { fetchMylist, fetchSeries, fetchUser, fetchUserVideosPage, MAX_PAGES, NicoError } from "./nico.ts";
import type { NicoVideo } from "./nico.ts";
import type { ListKey, ListOwner, ListType } from "./types.ts";

export type FetchOutcome = { ok: true } | { ok: false; status: number; code: string };

interface Job extends ListKey {
  immediate: boolean;
  waiters: Array<(outcome: FetchOutcome) => void>;
}

export class Fetcher {
  private db: Db;
  private log: Logger;
  private pending = new Map<string, Job>();
  private running = false;
  private generation = 0;

  constructor(db: Db, log: Logger) {
    this.db = db;
    this.log = log;
  }

  // 取得を待ち行列に入れる。`immediate` は定期の取得より先に行う。
  // 同じ一覧の取得が並んでいたら、そこに相乗りする。
  enqueue(type: ListType, id: string, immediate: boolean): Promise<FetchOutcome> {
    const key = `${type}/${id}`;
    let job = this.pending.get(key);
    if (job === undefined) {
      job = { type, id, immediate, waiters: [] };
      this.pending.set(key, job);
      void this.pump();
    } else if (immediate) {
      job.immediate = true;
    }
    const target = job;
    return new Promise<FetchOutcome>((resolve) => target.waiters.push(resolve));
  }

  // 定期の取得。すでに並んでいる一覧は何もせず `false` を返す。
  enqueueScheduled(type: ListType, id: string): boolean {
    if (this.pending.has(`${type}/${id}`)) return false;
    void this.enqueue(type, id, false);
    return true;
  }

  // 新着チェックがオンの登録の一覧すべてを、定期の取得より先に取得する。
  enqueueAllEnabledNow(): void {
    for (const list of this.db.enabledLists()) this.enqueue(list.type, list.id, true);
  }

  // 待ち行列と取得の途中の結果を捨てる。
  reset(): void {
    this.generation += 1;
    for (const job of this.pending.values()) this.settle(job, { ok: false, status: 502, code: "WIPED" });
    this.pending.clear();
  }

  private settle(job: Job, outcome: FetchOutcome): void {
    for (const resolve of job.waiters) resolve(outcome);
    job.waiters = [];
  }

  // 待ち行列の次の 1 件。「今すぐ取得」を先に、そのほかは並んだ順。
  private nextKey(): string | null {
    let first: string | null = null;
    for (const [key, job] of this.pending) {
      if (job.immediate) return key;
      if (first === null) first = key;
    }
    return first;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const key = this.nextKey();
        if (key === null) break;
        const job = this.pending.get(key) as Job;
        this.pending.delete(key);
        this.settle(job, await this.process(job));
      }
    } finally {
      this.running = false;
    }
  }

  private async process(job: Job): Promise<FetchOutcome> {
    const generation = this.generation;
    const failed = (e: unknown): { ok: false; status: number; code: string } => {
      const error = e instanceof NicoError ? e : new NicoError(0, e instanceof Error ? e.name : "UNKNOWN");
      return { ok: false, status: error.status, code: error.code };
    };
    try {
      if (job.type === "mylist" || job.type === "series") {
        const list = job.type === "mylist" ? await fetchMylist(job.id) : await fetchSeries(job.id);
        if (generation !== this.generation) return { ok: false, status: 502, code: "WIPED" };
        let latest = 0;
        for (const item of list.items) {
          const at = job.type === "mylist" ? (item.addedAt ?? 0) : item.video.registeredAt;
          if (at > latest) latest = at;
        }
        const added = this.db.applyFullFetch({
          type: job.type,
          id: job.id,
          name: list.name,
          thumbnailUrl: list.thumbnailUrl,
          owner: list.owner,
          now: Date.now(),
          latestItemAt: latest > 0 ? latest : null,
          videos: list.items.map((item) => item.video),
          items: list.items.map((item, i) => ({ videoId: item.video.id, position: i, addedAt: item.addedAt })),
        });
        this.logFetched(job, list.name, list.items.length, added);
        return { ok: true };
      }

      // ユーザーの投稿動画。最初ですべてのページ、それ以降は新しい順に、一覧にある動画を含むページまで。
      const first = !this.db.hasFetched("user", job.id);
      let owner: ListOwner = { id: job.id, name: job.id, iconUrl: null };
      try {
        owner = await fetchUser(job.id);
      } catch {
        // 名前が取れないユーザーは ID を名前にし、アイコンを持たない
      }
      const known = first ? new Set<string>() : this.db.videoIdsInList("user", job.id);
      const videosById = new Map<string, NicoVideo>();
      const newVideoIds = new Set<string>();
      let collected = 0;
      let total = 0;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await fetchUserVideosPage(job.id, page);
        total = result.total;
        collected += result.videos.length;
        for (const video of result.videos) {
          videosById.set(video.id, video);
          if (!known.has(video.id)) newVideoIds.add(video.id);
        }
        if (result.videos.length === 0) break;
        if (result.videos.some((video) => known.has(video.id))) break;
        if (collected >= total) break;
      }
      if (generation !== this.generation) return { ok: false, status: 502, code: "WIPED" };
      this.db.applyUserFetch({ id: job.id, owner, now: Date.now(), videos: [...videosById.values()], newVideoIds: [...newVideoIds] });
      this.logFetched(job, owner.name, known.size + newVideoIds.size, newVideoIds.size);
      return { ok: true };
    } catch (e) {
      const outcome = failed(e);
      if (generation === this.generation) {
        this.db.recordFetchError(job.type, job.id, outcome.status, outcome.code, Date.now());
        this.log.warn(`取得の失敗 ${job.type}/${job.id} HTTP ${outcome.status} ${outcome.code}`);
      }
      return outcome;
    }
  }

  private logFetched(list: ListKey, name: string, count: number, added: number): void {
    this.log.info(`取得 ${list.type}/${list.id}「${name}」動画 ${count} 本・新しく ${added} 本`);
  }
}
