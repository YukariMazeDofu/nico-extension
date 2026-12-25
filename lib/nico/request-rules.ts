import type { Browser } from 'wxt/browser';

/**
 * watch ページへの要求を書き換える declarativeNetRequest の規則。
 * 動的な規則として登録する。静的な規則（`rule_resources`）は、Titanium 159（Android）がフォルダから読み込めない。
 */
const RULES: Browser.declarativeNetRequest.Rule[] = [
  // `nico-ext=off` の付いた URL は公式プレイヤーで開く
  {
    id: 1,
    priority: 2,
    action: { type: 'allow' },
    condition: {
      regexFilter: String.raw`^https://www\.nicovideo\.jp/(watch|shorts)/[^?]*\?(.*&)?nico-ext=off(&|$)`,
      resourceTypes: ['main_frame'],
    },
  },
  // `/shorts` のリダイレクト先は公式のフィードで開く
  {
    id: 4,
    priority: 2,
    action: { type: 'allow' },
    condition: {
      regexFilter: String.raw`^https://www\.nicovideo\.jp/shorts/[^?]*\?(.*&)?source_recommend_id=`,
      resourceTypes: ['main_frame'],
    },
  },
  // 直接開いた watch ページとショート動画のページ。リダイレクト先は `link.ts` の `directWatchOf` で読む
  {
    id: 2,
    priority: 1,
    action: {
      type: 'redirect',
      redirect: { regexSubstitution: String.raw`https://www.nicovideo.jp/robots.txt#nico-ext-watch/\1\2` },
    },
    condition: {
      regexFilter: String.raw`^https://www\.nicovideo\.jp/(?:watch|shorts)/((?:sm|nm|so|ss)[0-9]+)/?(\?.*)?$`,
      resourceTypes: ['main_frame'],
    },
  },
  // watch ページの取得。`Android` を含む UA は `sp.nicovideo.jp` へリダイレクトされる
  {
    id: 3,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'User-Agent',
          operation: 'set',
          value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
        },
      ],
    },
    condition: { urlFilter: '|https://www.nicovideo.jp/watch/', resourceTypes: ['xmlhttprequest'] },
  },
];

/** 登録してある動的な規則を、すべて `RULES` に置き換える */
export async function registerRequestRules() {
  const registered = await browser.declarativeNetRequest.getDynamicRules();
  await browser.declarativeNetRequest.updateDynamicRules({ removeRuleIds: registered.map((r) => r.id), addRules: RULES });
}
