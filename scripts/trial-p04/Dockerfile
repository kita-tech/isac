# Phase 4 の実機試験だけのイメージ。ISAC のファイルは入れない（run-container.sh は、この 1 ファイルだけを標準入力で渡す）。
# ここではホスト（claude・codex）を、版の確認のためでも起動しない。導入時のスクリプトも動かさない。
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 procps \
    && rm -rf /var/lib/apt/lists/*
# Claude Code は、利用環境に合わせた配布物を直接入れる（本体のパッケージは、導入時のスクリプトで置き換えるため）
RUN case "$(dpkg --print-architecture)" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) exit 1 ;; esac \
    && npm install -g --ignore-scripts --no-audit --no-fund --no-update-notifier \
        @openai/codex@0.178.0 "@anthropic-ai/claude-code-linux-${arch}@2.1.355" \
    && ln -s "/usr/local/lib/node_modules/@anthropic-ai/claude-code-linux-${arch}/claude" /usr/local/bin/claude \
    && test -x /usr/local/bin/claude && test -x /usr/local/bin/codex \
    && rm -rf /root/.npm
# 渡した場所に書けるよう、使う人と同じ番号の利用者にする。HOME は起動時に tmpfs を載せるので、ログインはディスクに残らない
ARG TRIAL_UID=1000
ARG TRIAL_GID=1000
RUN userdel -r node \
    && groupadd -o -g "$TRIAL_GID" trial \
    && useradd -o -u "$TRIAL_UID" -g "$TRIAL_GID" -d /home/trial -M -s /bin/bash trial \
    && touch /etc/isac-trial-image
ENV HOME=/home/trial LANG=C.UTF-8 DISABLE_AUTOUPDATER=1 DISABLE_UPDATES=1
USER trial
WORKDIR /
CMD ["/bin/false"]
