export const ORIGIN = 'https://www.nicovideo.jp';

export const HOST = new URL(ORIGIN).hostname;

export const NVAPI = 'https://nvapi.nicovideo.jp';

export const watchPath = (videoId: string) => `/watch/${videoId}`;

export const watchUrl = (videoId: string) => `${ORIGIN}${watchPath(videoId)}`;

/** 公式のページのリンクが使う、動画のページの URL。ショート動画は `/watch/` と `/shorts/` の 2 つ */
export const pageUrls = (videoId: string) =>
  videoId.startsWith('ss') ? [watchUrl(videoId), `${ORIGIN}/shorts/${videoId}`] : [watchUrl(videoId)];

/** リダイレクト（`request-rules.ts`）の対象外で、公式プレイヤーで開く watch ページの URL */
export const officialWatchUrl = (videoId: string) => `${watchUrl(videoId)}?nico-ext=off`;

export const tagUrl = (name: string) => `${ORIGIN}/tag/${encodeURIComponent(name)}`;

export const userUrl = (userId: number | string) => `${ORIGIN}/user/${userId}`;

export const channelUrl = (channelId: string) => `https://ch.nicovideo.jp/${channelId}`;

export const seriesUrl = (seriesId: number | string) => `${ORIGIN}/series/${seriesId}`;

export const accessRightsHlsUrl = (videoId: string, actionTrackId: string) =>
  `${NVAPI}/v1/watch/${videoId}/access-rights/hls?actionTrackId=${actionTrackId}`;

export const watchApiUrl = (videoId: string) => `${NVAPI}/v4/watch/${videoId}`;

export const watchLazyUrl = (videoId: string, actionTrackId: string) => `${NVAPI}/v4/watch/lazy/${videoId}?actionTrackId=${actionTrackId}`;
