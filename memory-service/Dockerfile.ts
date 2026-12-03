# Memory Service（TypeScript 版）。Python 版（Dockerfile）と入れ替えるまで、別のファイルにしておく。
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /app/dist/node.mjs ./node.mjs
COPY migrations ./migrations
RUN mkdir -p /data
ENV DATABASE_PATH=/data/memory.db MIGRATIONS_DIR=/app/migrations PORT=8000
EXPOSE 8000
# node:sqlite は Node 22 では実験的な扱いで、起動のたびに警告が出るので止める
CMD ["node", "--no-warnings", "node.mjs"]
