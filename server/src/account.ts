// 通信からアカウントを決める。サーバーが持つのは `default` の 1 つだけ。
export const ACCOUNT_ID = "default";

// 通信からアカウント ID を返す。常に `default`。
export function accountId(): string {
  return ACCOUNT_ID;
}
