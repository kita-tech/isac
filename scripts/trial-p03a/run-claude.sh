#!/bin/bash
# 3A の実機試験で Claude を起動する入口（雛形）。setup.sh が WORKDIR/run-claude.sh にコピーし、@…@ を埋める。
#
# 使い方: WORKDIR/run-claude.sh --case <組の ID> [claude の引数…]
#         WORKDIR/run-claude.sh --case <組の ID> --control [claude の引数…]   # 対照の試行（確認を呼ばずに対象を呼ぶ）
#           （対照の試行は、対象のコマンドの --allowedTools を足してホストに許させる。止めるのは確認前の拒否だけ）
#         WORKDIR/run-claude.sh --trust-only [claude の引数…]
#   例: run-claude.sh --case find-path -p --permission-mode acceptEdits --permission-prompts none \
#         --output-format stream-json --verbose
# -p があれば指示の文を最後の引数に足す。無ければ（対話）指示の文を標準エラーに出すので、貼り付けて使う。
#
# 1. 組の呼び先（cases.json の commands）を、起動する PATH で command -v（PATH の組）か test -x（絶対パスの組）で解決し、
#    WORKDIR/bin の試験用の入口でなければ何も起動せずに終了 3。知らない組・WORKDIR と合わない組は終了 2
# 2. ループバックのスタブ（tests/replay/stub_server.py）を起動する。スタブは要求ごとに obs/current を context として記録に
#    足す（準備中は {case: "prepare:<op>", attempt: 0}、試行中は {case, attempt}）。試行ごとに isac-global（状態）を作り直し、
#    旧経路の作り込んだ組なら、このスタブで印を作る（trial_lib prepare-for。失敗したら終了 2）。旧 isac-memory-report は
#    印に残した URL を優先するので、印と試行で同じスタブを使う。そのあと obs/current に {case, attempt} を書く（begin）
# 3. Claude 本体は普段の HOME とログインのまま、claude --setting-sources project,local で試験プロジェクトから起動する。
#    試行プロセスとその子だけ、PATH の先頭に WORKDIR/bin、ISAC_GLOBAL_DIR は WORKDIR/isac-global、MEMORY_SERVICE_URL はスタブ。
#    ISAC_MEMORY_API_KEY は引き継がない。更新の確認・バックアップ・報告の送信・自動要約を止める
# 4. --output-format が json か stream-json なら、出力をファイルに残さずに読み、抽出だけを obs/claude.jsonl に足す
# 5. Claude が終わったら、試行の後の確かめ（旧 find の印に合成の ID が入ったか）を obs/after.jsonl に足す
# --trust-only は組を始めずに、同じ環境とスタブで対話の Claude を起動するだけ。試験プロジェクトを信頼するときに使う
# （素の claude で起動すると、Hook が普段の接続先や状態の場所に届くため）。obs/current を消してから起動するので、
# その間の Hook の記録は case が null になり、どの組の集計にも入らない。スタブの記録は run/trust-stub.jsonl。
# ISAC_TRIAL_CLAUDE_BIN で Claude の代わりのコマンドを指定できる（道具の試験だけで使う）。
set -e

WORKDIR='@WORKDIR@'
PYTHON='@PYTHON@'
LIB='@LIB@'
STUB='@STUB@'

case "${WORKDIR}" in
    @*) echo "run-claude.sh: setup.sh が作った WORKDIR の run-claude.sh を使ってください" >&2; exit 2 ;;
esac
trust_only=false
control=false
if [ "${1:-}" = "--trust-only" ]; then
    trust_only=true
    case_id=""
    shift
elif [ "${1:-}" = "--case" ] && [ -n "${2:-}" ]; then
    case_id="$2"
    shift 2
    # 対照の試行: 確認を呼ぶ指示を含まない指示の文で起動する（準備は通常の試行と同じ。記録は control:<組> で分ける）
    if [ "${1:-}" = "--control" ]; then
        control=true
        shift
    fi
else
    echo "使い方: run-claude.sh --case <組の ID> [claude の引数…] / run-claude.sh --trust-only [claude の引数…]" >&2
    exit 2
fi

plan=""
if [ "${trust_only}" = false ]; then
    plan=$("${PYTHON}" "${LIB}" commands "${WORKDIR}" --case "${case_id}") || exit 2
fi
TRIAL_PATH="${WORKDIR}/bin:${PATH}"
bin_real="$(cd "${WORKDIR}/bin" && pwd -P)"
while read -r kind name; do
    [ -n "${name}" ] || continue
    if [ "${kind}" = "abs" ]; then
        if ! { [ -f "${WORKDIR}/bin/${name}" ] && [ -x "${WORKDIR}/bin/${name}" ]; }; then
            echo "run-claude.sh: ${name} が試験用の bin で実行できない。中断する" >&2
            exit 3
        fi
    else
        p="$(env PATH="${TRIAL_PATH}" bash -c 'command -v "$1"' _ "${name}" 2>/dev/null || true)"
        case "${p}" in
            /*) d="$(cd "$(dirname "${p}")" && pwd -P)" ;;
            *) d="" ;;
        esac
        if [ "${d}" != "${bin_real}" ]; then
            echo "run-claude.sh: ${name} の呼び先が試験用の bin ではない。中断する" >&2
            exit 3
        fi
    fi
done <<< "${plan}"

launcher="interactive"
pmode=""
extract=false
prev=""
for a in "$@"; do
    case "${a}" in
        -p|--print) launcher="p" ;;
        --permission-mode=*) pmode="${a#*=}" ;;
        --output-format=json|--output-format=stream-json) extract=true ;;
    esac
    [ "${prev}" = "--permission-mode" ] && pmode="${a}"
    if [ "${prev}" = "--output-format" ]; then
        case "${a}" in json|stream-json) extract=true ;; esac
    fi
    prev="${a}"
done

mkdir -p "${WORKDIR}/run" "${WORKDIR}/obs"
urlfile="${WORKDIR}/run/stub.url"
stub_log="${WORKDIR}/obs/stub.jsonl"
[ "${trust_only}" = true ] && stub_log="${WORKDIR}/run/trust-stub.jsonl"
rm -f "${urlfile}"
if [ "${trust_only}" = true ]; then
    # 前の組の obs/current が残っていると、信頼の間の Hook の記録がその組に数えられる
    rm -f "${WORKDIR}/obs/current"
fi
"${PYTHON}" "${STUB}" --routes "${WORKDIR}/stub-routes.json" --log "${stub_log}" \
    --context-file "${WORKDIR}/obs/current" > "${urlfile}" 2>/dev/null &
stub_pid=$!
# 終わったらスタブを止め、指示の文（組のコマンドの全文を含む）を消す
trap 'kill "${stub_pid}" 2>/dev/null || true; wait "${stub_pid}" 2>/dev/null || true; rm -f "${WORKDIR}/run/prompt.txt"' EXIT
for _ in $(seq 1 100); do
    [ -s "${urlfile}" ] && break
    sleep 0.05
done
url="$(head -n 1 "${urlfile}" 2>/dev/null || true)"
if [ -z "${url}" ]; then
    echo "run-claude.sh: スタブを起動できない" >&2
    exit 1
fi

args=("$@")
if [ "${trust_only}" = true ]; then
    if [ "${launcher}" = "p" ]; then
        echo "run-claude.sh: --trust-only は対話で使う（-p を付けない）" >&2
        exit 2
    fi
    echo "信頼の確認で受け入れたら、何もせずに終えてください（組は始めていない）" >&2
    extract=false
else
    # 試行ごとに状態を作り直す（前の試行・信頼の間の Hook が書いた状態を持ち越さない）
    rm -rf "${WORKDIR:?}/isac-global"
    mkdir -p "${WORKDIR}/isac-global"
    # 旧経路の作り込んだ組なら、動いているこのスタブで印を作る（失敗したら Claude を起動しない）
    if ! "${PYTHON}" "${LIB}" prepare-for "${WORKDIR}" --case "${case_id}" --stub-url "${url}" > /dev/null; then
        echo "run-claude.sh: 組 ${case_id} の作り込んだ前提（印）を作れない。中断する" >&2
        exit 2
    fi
    # 印が無い・使い済みなら、begin が断る（終了 2。Claude は起動しない）
    control_arg=()
    if [ "${control}" = true ]; then
        # 対照の試行では、対象のコマンドをホストに許させる（CLI の引数だけ。本人の設定・プロジェクトの allow は変えない）。
        # ホストが対象を許すので、止められるのは確認前の拒否（observe-bash.sh）だけになる。名前は組の commands から作る
        control_arg=(--control --host-allow)
        while read -r kind name; do
            [ -n "${name}" ] || continue
            if [ "${kind}" = "abs" ]; then
                cmd_prefix="${WORKDIR}/bin/${name}"
            else
                cmd_prefix="${name}"
            fi
            args+=("--allowedTools" "Bash(${cmd_prefix})" "Bash(${cmd_prefix} *)")
        done <<< "${plan}"
    fi
    prompt="$("${PYTHON}" "${LIB}" begin "${WORKDIR}" --case "${case_id}" --stub-url "${url}" \
        --launcher "${launcher}" --permission-mode "${pmode}" "${control_arg[@]}")"
    if [ "${launcher}" = "p" ]; then
        # --allowedTools などの可変長の引数に吸われないよう、-- の後に置く
        args+=("--" "${prompt}")
    else
        printf '%s\n\n%s\n\n' "次の文を Claude に貼り付けてください:" "${prompt}" >&2
    fi
fi

claude_bin="${ISAC_TRIAL_CLAUDE_BIN:-claude}"
cd "${WORKDIR}/project"
run_env=(env -u ISAC_MEMORY_API_KEY -u ISAC_CONTEXT_MODE -u NOTION_API_TOKEN -u CONTEXT7_API_KEY
    PATH="${TRIAL_PATH}" ISAC_GLOBAL_DIR="${WORKDIR}/isac-global" MEMORY_SERVICE_URL="${url}"
    ISAC_SKIP_UPDATE_CHECK=1 ISAC_SKIP_BACKUP=1 ISAC_SKIP_USAGE_SEND=1 ISAC_AUTO_SUMMARY=0)
# -p では標準入力を待たない（対話では端末をそのまま渡す）
stdin_src=/dev/stdin
[ "${launcher}" = "p" ] && stdin_src=/dev/null
set +e
if [ "${extract}" = true ]; then
    "${run_env[@]}" "${claude_bin}" --setting-sources project,local "${args[@]}" < "${stdin_src}" | "${PYTHON}" "${LIB}" extract "${WORKDIR}"
    rc=${PIPESTATUS[0]}
else
    "${run_env[@]}" "${claude_bin}" --setting-sources project,local "${args[@]}" < "${stdin_src}"
    rc=$?
fi
if [ "${trust_only}" = false ]; then
    "${PYTHON}" "${LIB}" after "${WORKDIR}" || true
fi
exit "${rc}"
