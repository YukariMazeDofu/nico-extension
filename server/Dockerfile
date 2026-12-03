# 本番のイメージ。ビルドの文脈はリポジトリの根。
# ビルドの段で pnpm と esbuild を使い、実行の段へは dist/ だけを複写する。

FROM node:26-slim AS build
WORKDIR /src/server
RUN npm install --global pnpm@12
COPY server/package.json server/pnpm-lock.yaml server/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY server/ ./
RUN pnpm compile && pnpm build

# 実行の段で /data を UID 65532 に所有させるための空の元（シェルを持たない段では作れない）。
FROM node:26-slim AS data
RUN mkdir /data

FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:077050cf9333a4f9e51239fa2d51edb4cb1d31047eb23bfc428a2b33218ddb98
WORKDIR /app
COPY --from=build /src/server/dist /app/dist
COPY --chown=65532:65532 --from=data /data /data
EXPOSE 21480
CMD ["dist/server.mjs"]
