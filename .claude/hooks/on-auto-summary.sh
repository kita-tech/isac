#!/bin/bash
# 自動要約のきっかけ（docs/DESIGN_auto_summary.md §1）
#
# 使い方（.claude/settings.json のフック）:
#   Stop         → on-auto-summary.sh stop
#   PreCompact   → on-auto-summary.sh pre-compact
#   SessionEnd   → on-auto-summary.sh session-end
#   SessionStart → on-auto-summary.sh session-start   （前回動かなかったセッションの拾い直し）
#
# このフックは条件を確かめて、ワーカー（auto-summary-worker.py）を裏で起動するだけで、すぐ終わる
# （SessionEnd のフックの持ち時間は既定で 1.5 秒）。要約するか（間引き）はワーカーが決める。
#
# 何もしない条件:
#   - 自動要約が無効（~/.isac/config.yaml の auto_summary_enabled が true でない。環境変数 ISAC_AUTO_SUMMARY=1 で有効にもできる）
#   - ワーカーが動かしている claude -p の中（ISAC_AUTO_SUMMARY_WORKER=1。再帰の防止）
#   - 対話セッションではない（CLAUDE_CODE_ENTRYPOINT が cli 以外。/isac-pr-review-v2 の /code-review など、
#     ヘッドレスの claude -p まで要約しない。auto_summary_include_headless: true で含める）
#   - Stop で stop_hook_active が true（Stop フックによる継続中）

EVENT="${1:-}"
INPUT=$(cat 2>/dev/null || echo "")

[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0

ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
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

if [ "${CLAUDE_CODE_ENTRYPOINT:-cli}" != "cli" ]; then
    case "$(config_value auto_summary_include_headless)" in
        1|true|yes) ;;
        *) exit 0 ;;
    esac
fi

case "$EVENT" in
    stop|pre-compact|session-end|session-start) ;;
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
nohup python3 "$WORKER" --event "$EVENT" --session-id "$SESSION_ID" \
    --transcript "$TRANSCRIPT" --project-dir "$PROJECT_DIR" < /dev/null > /dev/null 2>&1 &
exit 0
