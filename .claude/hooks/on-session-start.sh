#!/bin/bash
# on-session-start.sh
# セッション開始時に軽量ステータスを自動表示
#
# 表示項目（3つに限定）:
#   1. Memory Service ヘルス
#   2. ISACアップデート通知（キャッシュのみ参照、git fetch禁止）
#   3. 現在のプロジェクトID
#
# 記憶の報告の決まり（注入の形が index で、Memory Service につながるときだけ出す）:
#   場面を選んで記憶の見出しを出し（isac-memory-report find）、どれを読んだかを報告する決まり（鉄則・順番・場面・言い訳と現実の表・赤信号）。
#   注入の形は on-prompt.sh と同じ isac_context_mode（_memory_report.sh）で決める。summary のとき（設定した・プロジェクトが
#   索引の用意をしていない）・Memory Service につながらないときは出さない（on-prompt.sh が案内を出さないため）
#
# あと片付け（表示はしない）:
#   - 入力（stdin の JSON）の source が compact・clear・startup のとき、そのセッションの「注入済みの記憶の覚え書き」
#     （~/.isac/state/context-injected/<session_id>。on-prompt.sh が書く）と「見出しを出した記憶の覚え書き」
#     （~/.isac/state/memory-seen/<session_id>。isac-memory-report find が書く）を消して、数え直す。resume は消さない
#   - 最後に書き換えてから 7 日を超えた覚え書きを消す（find -mtime +7。実際には 8 日以上たったもの）
#   - 記憶の報告の状態（~/.isac/state/memory-report/。on-prompt.sh・isac-memory-report・on-stop-memory-report.sh が書く）も、
#     同じく 7 日を超えたものを消す
#
# 裏で動かすもの（待たない）:
#   - 記憶の報告のうち、まだ Memory Service に送っていないものを送る（memory-report-send.sh）
#   - 記憶のデータベースの自動バックアップ（memory-backup.py）
#
# パフォーマンス制約:
#   - git fetch は絶対に実行しない
#   - 全体で2秒以内に完了
#   - 全コマンドに || true で非ブロッキング

# 自動要約のワーカーが動かす claude -p の中では何もしない（再帰と、要約用のセッションへの注入・記録を防ぐ）
[ "${ISAC_AUTO_SUMMARY_WORKER:-}" = "1" ] && exit 0

set -e

# 入力（SessionStart の JSON）を読む。端末でなければ読むが、閉じない入力でも 1 秒で諦める（フックを止めない）
INPUT=""
[ -t 0 ] || IFS= read -r -d '' -t 1 INPUT || true
ISAC_GLOBAL_DIR="${ISAC_GLOBAL_DIR:-$HOME/.isac}"
_isac_event=SessionStart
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

if declare -F isac_drain_pending >/dev/null; then
    isac_drain_pending </dev/null >/dev/null 2>&1 &
fi

# 環境変数
MEMORY_URL="${MEMORY_SERVICE_URL:-http://localhost:8100}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Memory Service を呼ぶ共通関数（API キーを付ける isac_curl）。プロジェクトに _memory.sh のリンクがまだ無い
# （isac update のあと isac init をまだ流していない）ときは ~/.isac/hooks から読み、それも無ければ素の curl で動く
_ISAC_HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${_ISAC_HOOK_DIR}/_memory.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_memory.sh"
elif [ -f "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory.sh" ]; then
    source "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory.sh"
else
    isac_curl() { curl "$@"; }
fi
if [ -f "${_ISAC_HOOK_DIR}/_injected.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_injected.sh"
elif [ -f "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_injected.sh" ]; then
    source "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_injected.sh"
else
    isac_injected_reset() { return 0; }
    isac_injected_prune() { return 0; }
fi
if [ -f "${_ISAC_HOOK_DIR}/_memory_report.sh" ]; then
    source "${_ISAC_HOOK_DIR}/_memory_report.sh"
elif [ -f "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory_report.sh" ]; then
    source "${ISAC_GLOBAL_DIR:-$HOME/.isac}/hooks/_memory_report.sh"
else
    isac_report_prune() { return 0; }
    isac_report_spawn_send() { return 0; }
    isac_context_mode() { ISAC_CONTEXT_MODE_RESOLVED="summary"; ISAC_CONTEXT_MODE_REASON="no_memory_report_lib"; }
fi
source "${SCRIPT_DIR}/_log.sh"

SESSION_ID=$(printf '%s\n' "${INPUT}" | jq -r '.session_id // ""' 2>/dev/null || true)
SESSION_SOURCE=$(printf '%s\n' "${INPUT}" | jq -r '.source // ""' 2>/dev/null || true)
case "${SESSION_SOURCE}" in
    compact|clear|startup)
        isac_injected_reset "${SESSION_ID}" || true
        # isac_seen_* は、古い _memory_report.sh には無い（無ければ何もしない）
        isac_seen_reset "${SESSION_ID}" 2>/dev/null || true ;;
esac
isac_injected_prune || true
isac_report_prune || true
isac_seen_prune 2>/dev/null || true

# グローバル設定からMemory URLを取得
if [ -z "${MEMORY_SERVICE_URL:-}" ] && [ -f "${ISAC_GLOBAL_DIR}/config.yaml" ]; then
    CONFIGURED_URL=$(grep -E "^memory_service_url:" "${ISAC_GLOBAL_DIR}/config.yaml" 2>/dev/null | sed 's/memory_service_url:[[:space:]]*//' | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"' || true)
    if [ -n "${CONFIGURED_URL}" ]; then
        MEMORY_URL="${CONFIGURED_URL}"
    fi
fi

# ========================================
# 1. Memory Service ヘルスチェック
# ========================================
MEMORY_STATUS=""
HEALTH=""
if HEALTH=$(isac_curl -s --connect-timeout 1 "${MEMORY_URL}/health" 2>/dev/null) && [ -n "${HEALTH}" ]; then
    MEMORY_STATUS="ok"
else
    MEMORY_STATUS="down"
fi
# まだ送っていない記憶の報告があれば、裏で送る（通信の失敗などの拾い直し。待たない）
if [ "${MEMORY_STATUS}" = "ok" ]; then
    isac_report_spawn_send || true
fi

# ========================================
# 2. ISACアップデート通知（キャッシュのみ）
# ========================================
UPDATE_STATUS=""
# ISAC のソースの場所: isac install / isac update が ~/.isac/.source_dir に書き残したものを使う。
# 無ければ（古いインストール、ISAC リポジトリ自身の .claude/hooks から動くとき）フックの2つ上を使うが、
# そこが ISAC のリポジトリ（bin/isac がある）のときだけにする。プロジェクトの .claude/hooks（~/.isac/hooks への
# リンク）から動くと2つ上はプロジェクト自身なので、その git と ISAC のバージョンを比べて「更新あり」と誤判定していた
ISAC_SOURCE_DIR=""
if [ -f "${ISAC_GLOBAL_DIR}/.source_dir" ]; then
    ISAC_SOURCE_DIR=$(head -1 "${ISAC_GLOBAL_DIR}/.source_dir" 2>/dev/null || true)
fi
if [ -z "${ISAC_SOURCE_DIR}" ] || [ ! -f "${ISAC_SOURCE_DIR}/bin/isac" ]; then
    ISAC_SOURCE_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
    [ -f "${ISAC_SOURCE_DIR}/bin/isac" ] || ISAC_SOURCE_DIR=""
fi
ISAC_CACHE_FILE="${ISAC_GLOBAL_DIR}/.version_cache"

# ISAC_SKIP_UPDATE_CHECK=1 で更新チェックを明示スキップ（更新バナー抑止・テストの決定化用）
# -e: ファイルでもディレクトリでも存在すれば真（git worktree では .git はファイル）
if [ "${ISAC_SKIP_UPDATE_CHECK:-}" = "1" ]; then
    UPDATE_STATUS="up_to_date"
elif [ -n "${ISAC_SOURCE_DIR}" ] && [ -e "${ISAC_SOURCE_DIR}/.git" ] && [ -f "${ISAC_CACHE_FILE}" ]; then
    LOCAL_HEAD=$(git -C "${ISAC_SOURCE_DIR}" rev-parse --short HEAD 2>/dev/null || true)
    CACHED_REMOTE=$(cat "${ISAC_CACHE_FILE}" 2>/dev/null || true)

    if [ -n "${LOCAL_HEAD}" ] && [ -n "${CACHED_REMOTE}" ]; then
        # キャッシュの最新版が手元の履歴に含まれていれば、手元のほうが同じか新しい
        # （git pull の後はキャッシュが古いまま残るので、ハッシュの一致だけで比べると更新ありと誤判定する）
        if [ "${LOCAL_HEAD}" = "${CACHED_REMOTE}" ] || \
           git -C "${ISAC_SOURCE_DIR}" merge-base --is-ancestor "${CACHED_REMOTE}" HEAD 2>/dev/null; then
            UPDATE_STATUS="up_to_date"
        else
            UPDATE_STATUS="update_available"
        fi
    else
        UPDATE_STATUS="unknown"
    fi
else
    UPDATE_STATUS="unknown"
fi

# ========================================
# 3. 現在のプロジェクトID
# ========================================
PROJECT_ID=""

# .isac.yaml を親ディレクトリまで探索
find_project_id() {
    local dir="${PWD}"
    while [ "${dir}" != "/" ]; do
        if [ -f "${dir}/.isac.yaml" ]; then
            grep -E '^project_id:' "${dir}/.isac.yaml" 2>/dev/null | sed 's/^project_id:[[:space:]]*//' | sed 's/[[:space:]]*$//' | tr -d '"' | tr -d "'" || true
            return 0
        fi
        dir="$(dirname "${dir}")"
    done
    return 1
}

PROJECT_ID=$(find_project_id 2>/dev/null || true)

# ========================================
# 出力
# ========================================

# 異常項目を収集
HAS_WARNING=false

WARN_MEMORY=""
if [ "${MEMORY_STATUS}" = "down" ]; then
    WARN_MEMORY="  Memory Service: Not connected (${MEMORY_URL})"
    HAS_WARNING=true
fi

WARN_UPDATE=""
if [ "${UPDATE_STATUS}" = "update_available" ]; then
    WARN_UPDATE="  ISAC: Update available (run 'isac status' for details)"
    HAS_WARNING=true
fi

WARN_PROJECT=""
if [ -z "${PROJECT_ID}" ]; then
    WARN_PROJECT="  Project: Not configured (run 'isac init')"
    HAS_WARNING=true
fi

# 出力フォーマット
if [ "${HAS_WARNING}" = false ]; then
    # 正常時: 1行サマリー
    PROJECT_DISPLAY="${PROJECT_ID:-default}"
    UPDATE_DISPLAY="up to date"
    if [ "${UPDATE_STATUS}" = "unknown" ]; then
        UPDATE_DISPLAY="unknown"
    fi
    echo "ISAC: Memory connected | project: ${PROJECT_DISPLAY} | ${UPDATE_DISPLAY}"
else
    # 異常時: 問題項目のみ警告表示
    echo "ISAC Status:"
    [ -n "${WARN_MEMORY}" ] && echo "${WARN_MEMORY}" || true
    [ -n "${WARN_UPDATE}" ] && echo "${WARN_UPDATE}" || true
    [ -n "${WARN_PROJECT}" ] && echo "${WARN_PROJECT}" || true
fi

# ========================================
# 4. AI による記憶の自動整理（直近24時間）を 1 行で知らせる（docs/DESIGN_auto_summary.md §6）
#    承認は求めない。変更・要確認・失敗が無ければ何も出さない
# ========================================
if [ "${MEMORY_STATUS}" = "ok" ]; then
    SINCE=$(date -u -v-24H +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%S 2>/dev/null || true)
    if [ -n "${SINCE}" ]; then
        DIGEST=$(isac_curl -s --max-time 1 "${MEMORY_URL}/auto-changes/summary?since=${SINCE}&actor=auto-summary" 2>/dev/null || true)
        FAILS=0
        USAGE="0 0 0"
        AS_LOG="${ISAC_GLOBAL_DIR}/logs/auto-summary.log"
        if [ -f "${AS_LOG}" ]; then
            FAILS=$(awk -v s="${SINCE}" '$1 >= s && / (error|reconcile error)/ {n++} END {print n+0}' "${AS_LOG}" 2>/dev/null || echo 0)
            # 要約を実行した回数（ok の行）と、入力・出力のトークンの合計（ログの tokens in=N out=M）
            USAGE=$(awk -v s="${SINCE}" '$1 >= s && / ok: / && match($0, /tokens in=[0-9]+ out=[0-9]+/) {
                split(substr($0, RSTART, RLENGTH), a, /[= ]/); runs++; tin += a[3]; tout += a[5]
            } END {print runs+0, tin+0, tout+0}' "${AS_LOG}" 2>/dev/null || echo "0 0 0")
        fi
        set -- ${USAGE}
        RUNS="${1:-0}"; TIN="${2:-0}"; TOUT="${3:-0}"
        LINE=$(printf '%s\n' "${DIGEST}" | jq -r --argjson fails "${FAILS:-0}" --argjson runs "${RUNS}" --argjson tin "${TIN}" --argjson tout "${TOUT}" '
            def tok: if . >= 10000 then "\((. / 1000 | floor) / 10)万" else tostring end;
            select(.counts) |
            [ (if .counts.stored > 0 then "保存 \(.counts.stored)" else empty end),
              (if .counts.updated > 0 then "更新 \(.counts.updated)" else empty end),
              (if .counts.deprecated > 0 then "置き換え・廃止 \(.counts.deprecated)" else empty end),
              (if .counts.flagged > 0 then "要確認の印 \(.counts.flagged)" else empty end),
              (if $fails > 0 then "失敗 \($fails)" else empty end) ] as $parts |
            if ($parts | length) > 0 or .needs_review_total > 0 or $runs > 0 then
                "ISAC: AI の記憶整理（24時間）: " + (if ($parts | length) > 0 then ($parts | join("・")) else "変更なし" end)
                + (if .needs_review_total > 0 then "（要確認の記憶 計 \(.needs_review_total) 件）" else "" end)
                + (if $runs > 0 then "／要約 \($runs) 回・入力 \($tin | tok)・出力 \($tout | tok) トークン" else "" end)
                + " → /isac-memory changes で一覧"
            else empty end' 2>/dev/null || true)
        [ -n "${LINE}" ] && echo "${LINE}"
    fi

    # 照合の候補が上限に近い（上限ちょうどなら、古い・重要度の低い記憶は照合されていない）。/health の candidate_pressure
    PRESSURE=$(printf '%s\n' "${HEALTH}" | jq -r '
        (.candidate_pressure // {}) | to_entries | select(length > 0) |
        "ISAC: 記憶の照合の候補が上限に" + (if any(.[]; .value.reached) then "達しています（取りこぼしあり）" else "近づいています" end)
        + ": " + (map("\(.key) \(.value.count)/\(.value.cap)") | join("・")) + " → docs/MEMORY_SERVICE.md「クエリとの照合」"' 2>/dev/null || true)
    [ -n "${PRESSURE}" ] && echo "${PRESSURE}"
fi

# ========================================
# 5. 記憶のデータベースの自動バックアップ（最後のバックアップから 24 時間たっていれば、裏で取る）
#    config.yaml の memory_backup_enabled: false で止められる。結果は ~/.isac/logs/memory-backup.log
# ========================================
if [ "${MEMORY_STATUS}" = "ok" ] && [ "${ISAC_SKIP_BACKUP:-}" != "1" ]; then
    BACKUP_ENABLED=$(grep -E '^memory_backup_enabled:' "${ISAC_GLOBAL_DIR}/config.yaml" 2>/dev/null | sed 's/^memory_backup_enabled:[[:space:]]*//' | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"'"'" || true)
    BACKUP_SCRIPT="${ISAC_GLOBAL_DIR}/hooks/memory-backup.py"
    if [ "${BACKUP_ENABLED}" != "false" ] && [ -f "${BACKUP_SCRIPT}" ] && command -v python3 > /dev/null 2>&1; then
        nohup python3 "${BACKUP_SCRIPT}" --if-older-than-hours 24 --quiet < /dev/null > /dev/null 2>&1 &
    fi
fi

# ========================================
# 6. 記憶の報告の決まり（注入の形が index で、Memory Service につながるときだけ）
#    発言ごとの注入（on-prompt.sh）は鉄則の 1 行と呼び方だけにして小さく保ち、長い決まりはセッションの始めに 1 回だけ出す
#    （startup・resume・compact・clear のどれでも出る）。文面は claude -p で確かめて決めた
#    （docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md「考えた方法と試験の結果」）
# ========================================
#    注入の形は on-prompt.sh と同じ isac_context_mode で決める（プロジェクトが索引の用意をしていなければ summary）
isac_context_mode
CONTEXT_MODE="${ISAC_CONTEXT_MODE_RESOLVED:-summary}"
# find の関数が無い古い _memory_report.sh では、on-prompt.sh も案内を出さない
if [ "${CONTEXT_MODE}" = "index" ] && ! declare -F isac_report_is_find > /dev/null; then
    CONTEXT_MODE="summary"
    ISAC_CONTEXT_MODE_REASON="old_memory_report_lib"
fi
if [ "${CONTEXT_MODE}" != "index" ] && [ "${ISAC_CONTEXT_MODE_REASON:-}" != "configured" ]; then
    isac_log "on-session-start" "MODE summary reason=${ISAC_CONTEXT_MODE_REASON:-unknown}"
fi

print_report_rules() {
    cat <<'RULES'

## 📇 ISAC: 記憶の報告の決まり
発言ごとに、その発言の印が出る。出た発言では、次の鉄則を守る。

```
場面を選んで記憶の見出しを出し、どれを読んだかを報告するまで、返答も作業も始めない
```

順番: ① 発言を受けてこれからする作業を 1〜2 行にまとめ、これから通りそうな場面をすべて選ぶ（何個でもよい。無ければ none）
→ ② isac-memory-report find --turn <印> --scene <場面,…> '<作業>' を呼ぶ。関係する記憶の見出しと ID が出る（' と改行は書かない）
→ ③ 今の作業のやり方や判断が変わりそうな記憶は全文を見て（話題が近いだけなら読まない）、どの記憶を読んだかを isac-memory-report --turn <印> で報告する（ok と出れば済み）
→ ④ 返答・作業を始める

場面:
- design: 方針を決める、案を比べる、仕様を相談する、設計書や計画を書く
- build: コード・フック・スキル・文書を書く、直す
- test: テストを書く・流す、効果を測る
- review: コミット、PR を作る、コードレビュー、CI
- release: マージ後の後片付け、デプロイ、更新の配布、データの移行
- investigate: 原因や現状を調べる、ログ・データ・記憶を見る、集計する
- operate: サーバーや画面の起動・停止、ブラウザや外部サービスの操作、環境の準備

- use=全文を読んで使う・skip=全文を読んだが使わない・unread rest=残りは見出しだけで外した
- 読んだ記憶が 1 つも無くても報告する（unread rest）。none と、記憶が 0 件・出せなかったときは、報告も要らない
- 前に読んだ記憶は、読み直さずに use と報告してよい。作業の途中で場面が変わったら、同じ印でもう一度 find を呼んでよい
- 返答の文に報告を書かない。誤りが出たら、メッセージのとおり直して呼び直す
- 呼ばずに終えると、Stop のフックに止められて書き足すことになる（失敗の扱い）
- 背景の完了通知など、印の出ない発言では何もしなくてよい

| 言い訳 | 現実 |
|---|---|
| 「作業の指示だから、まず git やファイルを見てから」 | 作業の最初の 1 手より前に報告する |
| 「ただの質問・相談だから」 | 質問でも作業でも同じ。人の発言では毎回する |
| 「続きの作業だから、場面は前と同じ」 | 前に出した見出しは出ないので、軽い。毎回呼ぶ |
| 「先に答えて、最後に報告する」 | 鉄則は「報告するまで始めない」 |

赤信号（気づいたら、その場で find を呼ぶ）: 印が出ているのに、最初のツールが isac-memory-report でない／情報が足りないなどで作業が止まり、報告せずに返答を書こうとしている
RULES
}

if [ "${CONTEXT_MODE}" = "index" ] && [ "${MEMORY_STATUS}" = "ok" ]; then
    print_report_rules
fi

isac_log "on-session-start" "OK project=${PROJECT_ID:-none} memory=$MEMORY_STATUS update=$UPDATE_STATUS"

exit 0
