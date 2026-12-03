# 検証用: Python Workers のローカル実行（pywrangler は uv と Node の両方が要る）
FROM node:22-bookworm
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/
