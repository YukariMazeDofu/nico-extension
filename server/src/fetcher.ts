// 一覧の取得。取得の待ち行列（今すぐ取得を先にする）と、リクエストの間隔。
// 取得は 1 つずつ行う。ニコニコへのリクエストの間隔は nico.ts が守る。
import type { Db } from "./db.ts";
import { fetchMylist, fetchSeries, fetchUserName, fetchUserVideosPage, NicoError } from "./nico.ts";
import type { ListType } from "./types.ts";

export type FetchOutcome = { ok: true } | { ok: false; status: number; code: string };

interface Job {
  type: ListType;
  id: string;
  immediate: boolean;
  waiters: Array<(outcome: FetchOutcome) => void>;
}

export class Fetcher {
  private db: Db;
  private pending = new Map<string, Job>();
  private order: string[] = [];
  private running = false;
  private generation = 0;

  constructor(db: Db) {
    this.db = db;
  }

  // 取得を待ち行列に入れる。`immediate` は定期の取得より先に行う。
  // 同じ一覧の取得が並んでいたら、そこに相乗りする。
  enqueue(type: ListType, id: string, immediate: boolean): Promise<FetchOutcome> {
    const key = `${type}/${id}`;
    let job = this.pending.get(key);
    if (job === undefined) {
      job = { type, id, immediate, waiters: [] };
      this.pending.set(key, job);
      this.order.push(key);
      void this.pump();
    } else if (immediate) {
      job.immediate = true;
    }
    const target = job;
    return new Promise<FetchOutcome>((resolve) => target.waiters.push(resolve));
  }

  // 定期の取得。すでに並んでいる一覧は何もしない。
  enqueueScheduled(type: ListType, id: string): void {
    if (this.pending.has(`${type}/${id}`)) return;
    this.enqueue(type, id, false);
  }

  // 新着チェックがオンの登録の一覧すべてを、定期の取得より先に取得する。
  enqueueAllEnabledNow(): void {
    for (const list of this.db.enabledLists()) this.enqueue(list.type, list.id, true);
  }

  // 待ち行列と取得の途中の結果を捨てる。
  reset(): void {
    this.generation += 1;
    for (const key of this.order) {
      const job = this.pending.get(key);
      if (job !== undefined) this.settle(job, { ok: false, status: 502, code: "WIPED" });
    }
    this.pending.clear();
    this.order = [];
  }

  private settle(job: Job, outcome: FetchOutcome): void {
    for (const resolve of job.waiters) resolve(outcome);
    job.waiters = [];
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        let index = this.order.findIndex((key) => this.pending.get(key)?.immediate === true);
        if (index < 0) index = this.order.length > 0 ? 0 : -1;
        if (index < 0) break;
        const key = this.order[index] as string;
        this.order.splice(index, 1);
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
        this.db.applyFullFetch({
          type: job.type,
          id: job.id,
          name: list.name,
          now: Date.now(),
          latestItemAt: latest > 0 ? latest : null,
          videos: list.items.map((item) => item.video),
          items: list.items.map((item, i) => ({ videoId: item.video.id, position: i, addedAt: item.addedAt })),
        });
        return { ok: true };
      }

      // ユーザーの投稿動画。最初ですべてのページ、それ以降は新しい順に、一覧にある動画を含むページまで。
      const first = !this.db.hasFetched("user", job.id);
      let name = job.id;
      try {
        name = await fetchUserName(job.id);
      } catch {
        // 名前が取れないユーザーは ID を名前にする
        name = job.id;
      }
      const known = first ? new Set<string>() : this.db.videoIdsInList("user", job.id);
      const videosById = new Map<string, { id: string; title: string; duration: number; registeredAt: number; thumbnailUrl: string }>();
      const newVideoIds: string[] = [];
      let collected = 0;
      let total = 0;
      for (let page = 1; page <= 200; page++) {
        const result = await fetchUserVideosPage(job.id, page);
        total = result.total;
        collected += result.videos.length;
        for (const video of result.videos) {
          videosById.set(video.id, video);
          if (!known.has(video.id) && !newVideoIds.includes(video.id)) newVideoIds.push(video.id);
        }
        if (result.videos.length === 0) break;
        if (result.videos.some((video) => known.has(video.id))) break;
        if (collected >= total) break;
      }
      if (generation !== this.generation) return { ok: false, status: 502, code: "WIPED" };
      this.db.applyUserFetch({ id: job.id, name, now: Date.now(), videos: [...videosById.values()], newVideoIds });
      return { ok: true };
    } catch (e) {
      const outcome = failed(e);
      if (generation === this.generation) this.db.recordFetchError(job.type, job.id, outcome.status, outcome.code, Date.now());
      return outcome;
    }
  }
}
