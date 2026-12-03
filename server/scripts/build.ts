// 本番のビルド。サーバーと死活の確認を 1 つのファイルに束ね、Web UI のスクリプトと CSS を縮んでハッシュ付きの名前で
// `dist/public/` に出し、`.br` と `.gz` も作る。ハッシュ付きの名前は esbuild の `define` でサーバーに渡す。
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");
const publicOut = join(dist, "public");

async function buildAsset(name: string): Promise<string> {
  const result = await build({
    entryPoints: [join(root, "public", name)],
    bundle: true,
    write: false,
    minify: true,
  });
  const contents = result.outputFiles[0].text;
  const hash = createHash("sha256").update(contents).digest("hex").slice(0, 12);
  const dot = name.lastIndexOf(".");
  const hashed = `${name.slice(0, dot)}.${hash}${name.slice(dot)}`;
  writeFileSync(join(publicOut, hashed), contents);
  writeFileSync(join(publicOut, `${hashed}.br`), brotliCompressSync(contents));
  writeFileSync(join(publicOut, `${hashed}.gz`), gzipSync(contents));
  return `/${hashed}`;
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(publicOut, { recursive: true });

const js = await buildAsset("app.js");
const css = await buildAsset("app.css");

for (const name of ["manifest.webmanifest", "icon-192.png", "icon-512.png"]) {
  copyFileSync(join(root, "public", name), join(publicOut, name));
}

await build({
  entryPoints: [join(root, "src", "main.ts")],
  outfile: join(dist, "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  minifySyntax: true,
  minifyWhitespace: true,
  treeShaking: true,
  define: {
    "process.env.NODE_ENV": '"production"',
    "__WEBUI_ASSETS__": JSON.stringify({ js, css }),
  },
  legalComments: "none",
  sourcemap: false,
});

await build({
  entryPoints: [join(root, "src", "healthcheck.ts")],
  outfile: join(dist, "healthcheck.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  minifySyntax: true,
  minifyWhitespace: true,
  treeShaking: true,
  legalComments: "none",
  sourcemap: false,
});

console.log(`dist/server.mjs dist/healthcheck.mjs js=${js} css=${css}`);
