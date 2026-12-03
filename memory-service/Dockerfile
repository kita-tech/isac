# Memory Service（Node + SQLite ファイル）。同じソースを Cloudflare Workers + D1 でも動かす（wrangler.toml）。
# Node 24 を使う: Node 22 の node:sqlite は、文字列を NUL 文字（\u0000）の所で切って読む（✅ 実測。24 では直っている）
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/dist/node.mjs ./node.mjs
COPY migrations ./migrations
RUN mkdir -p /data
ENV DATABASE_PATH=/data/memory.db MIGRATIONS_DIR=/app/migrations PORT=8000
EXPOSE 8000
# node:sqlite は実験的な扱いで、起動のたびに警告が出るので止める
CMD ["node", "--no-warnings", "node.mjs"]
