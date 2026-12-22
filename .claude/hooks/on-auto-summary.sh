#!/bin/bash
# 自動要約のきっかけ（docs/DESIGN_auto_summary.md §1）
#
# 使い方（.claude/settings.json のフック）:
#   Stop         → on-auto-summary.sh stop
#   PreCompact   → on-auto-summary.sh pre-compact
#   SessionEnd   → on-auto-summary.sh session-end
#   SessionStart → on-auto-summary.sh session-start   （何もしない。拾い直しは人のいる会話のワーカーの終わりに行う。§8.16）
#
# このフックは条件を確かめて、ワーカー（auto-summary-worker.py）を裏で起動するだけで、すぐ終わる
# （SessionEnd のフックの持ち時間は既定で 1.5 秒）。要約するか（間引き）はワーカーが決める。
#
# 何もしない条件:
#   - 自動要約が無効（~/.isac/config.yaml の auto_summary_enabled が true でない。環境変数 ISAC_AUTO_SUMMARY=1 で有効にもできる）
#   - ワーカーが動かしている claude -p の中（ISAC_AUTO_SUMMARY_WORKER=1。再帰の防止）
#   - Stop で stop_hook_active が true（Stop フックによる継続中）
#
# 人がいた会話かどうか（/isac-pr-review の /code-review などのヘッドレスの claude -p を要約しない）は、ここでは見ない。
# ワーカーが会話の記録の出どころの項目で判定する（auto_summary_include_headless: true で含める）。
# CLAUDE_CODE_ENTRYPOINT では分けられない: Remote Control の会話も claude -p と同じ sdk-cli になる（2026-12-07。
# docs/superpowers/specs/2026-12-07-auto-summary-human-session-design.md）

EVENT="${1:-}"
INPUT=$(cat 2>/dev/null || echo "")

[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0

ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
_isac_event=AutoSummary
# >>> isac-route
ISAC_ENTRY_ROUTE_FORMAT=1
# 末尾の / があると -L がリンク先を調べる。読み込み前に起点自身を確かめる。
while [ "$ISAC_GLOBAL_DIR" != / ] && [[ "$ISAC_GLOBAL_DIR" = */ ]]; do
    ISAC_GLOBAL_DIR=${ISAC_GLOBAL_DIR%/}
done
[ ! -L "$ISAC_GLOBAL_DIR" ] && [ ! -L "$ISAC_GLOBAL_DIR/hooks" ] || exit 0
_isac_lib="$ISAC_GLOBAL_DIR/hooks/_runtime_route.sh"
if [ -f "$_isac_lib" ] && [ ! -L "$_isac_lib" ] && [ -r "$_isac_lib" ] &&
    source "$_isac_lib" >/dev/null 2>&1 && declare -F isac_route_dispatch >/dev/null; then
    # 関数に直接 2> を付けると、Bash が退避した stderr が裏の子にも残る。
    if (exec 2>/dev/null && isac_route_dispatch "$_isac_event" "$INPUT"); then exit 0; fi
else
    # 未導入を確かめられる旧経路だけ続行する。検索不能やリンク切れを欠落と見なさない。
    _isac_absent() {
        local path=$1
        [ ! -e "$path" ] && [ ! -L "$path" ] || return 1
        while [ "$path" != / ]; do
            path=${path%/*}
            path=${path:-/}
            # 信頼起点より上は HOME などの有効なリンクを許す。
            if [ "$path" = "$ISAC_GLOBAL_DIR" ] || [[ "$path" = "$ISAC_GLOBAL_DIR/"* ]]; then
                [ ! -L "$path" ] || return 1
            elif [ -L "$path" ] && [ ! -d "$path" ]; then
                return 1
            fi
            if [ -e "$path" ]; then [ -d "$path" ] && [ -x "$path" ] || return 1; fi
        done
    }
    if [ "${ISAC_RUNTIME:-legacy}" != legacy ] || [[ "$ISAC_GLOBAL_DIR" != /* ]] ||
        ! _isac_absent "$ISAC_GLOBAL_DIR/runtime" ||
        ! _isac_absent "$ISAC_GLOBAL_DIR/state/runtime/v1-control" ||
        ! _isac_absent "$ISAC_GLOBAL_DIR/state/runtime/routes"; then
        (source "$ISAC_GLOBAL_DIR/hooks/_log.sh" && isac_log route ROUTE_LIB_UNAVAILABLE) >/dev/null 2>&1 || :
        exit 0
    fi
fi
# <<< isac-route

CONFIG="${ISAC_GLOBAL_DIR}/config.yaml"
config_value() {
    grep -E "^$1:" "$CONFIG" 2>/dev/null | head -1 | sed "s/^$1:[[:space:]]*//; s/[[:space:]]\\{1,\\}#.*\$//; s/[[:space:]]*\$//" | tr -d '"'"'"
}

ENABLED="${ISAC_AUTO_SUMMARY:-}"
[ -z "$ENABLED" ] && ENABLED=$(config_value auto_summary_enabled)
case "$ENABLED" in
    1|true|yes) ;;
    *) exit 0 ;;
esac

case "$EVENT" in
    stop|pre-compact|session-end) ;;
    *) exit 0 ;;
esac

if [ "$EVENT" = "stop" ]; then
    ACTIVE=$(printf '%s\n' "$INPUT" | jq -r '.stop_hook_active // false' 2>/dev/null || echo "false")
    [ "$ACTIVE" = "true" ] && exit 0
fi

SESSION_ID=$(printf '%s\n' "$INPUT" | jq -r '.session_id // ""' 2>/dev/null || echo "")
TRANSCRIPT=$(printf '%s\n' "$INPUT" | jq -r '.transcript_path // ""' 2>/dev/null || echo "")
PROJECT_DIR=$(printf '%s\n' "$INPUT" | jq -r '.cwd // ""' 2>/dev/null || echo "")
[ -z "$PROJECT_DIR" ] && PROJECT_DIR="${CLAUDE_PROJECT_DIR:-$PWD}"
[ -z "$SESSION_ID" ] && exit 0

# ワーカーは ~/.isac/hooks のもの（isac update で配布）。ISAC 本体のリポジトリでは隣のファイルを使う
WORKER="${ISAC_GLOBAL_DIR}/hooks/auto-summary-worker.py"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "${SCRIPT_DIR}/auto-summary-worker.py" ] && WORKER="${SCRIPT_DIR}/auto-summary-worker.py"
[ -f "$WORKER" ] || exit 0
command -v python3 > /dev/null 2>&1 || exit 0

# 裏で起動して、すぐ戻る（標準入出力を切り離さないと、フックが終わるまで待たされる）
# 入力や設定を読んでいる間に停止した会話では、要約を起動しない。
if declare -F isac_route_dispatch >/dev/null && isac_route_dispatch AutoSummary "$INPUT" 2>/dev/null; then exit 0; fi
nohup python3 "$WORKER" --event "$EVENT" --session-id "$SESSION_ID" \
    --transcript "$TRANSCRIPT" --project-dir "$PROJECT_DIR" < /dev/null > /dev/null 2>&1 &
exit 0
