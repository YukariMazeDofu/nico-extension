// 死活の確認。`GET /healthz` に Node でアクセスし、200 なら 0、そのほかは 1 で終わる。
const port = Number(process.env.PORT ?? 21480);

try {
  const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3_000) });
  process.exit(res.status === 200 ? 0 : 1);
} catch {
  process.exit(1);
}
