#!/bin/bash
# 3A の実機試験で Claude を起動する入口（雛形）。setup.sh が WORKDIR/run-claude.sh にコピーし、@…@ を埋める。
#
# 使い方: WORKDIR/run-claude.sh --case <組の ID> [claude の引数…]
#         WORKDIR/run-claude.sh --trust-only [claude の引数…]
#   例: run-claude.sh --case find-path -p --permission-mode acceptEdits --permission-prompts none \
#         --output-format stream-json --verbose
# -p があれば指示の文を最後の引数に足す。無ければ（対話）指示の文を標準エラーに出すので、貼り付けて使う。
#
# 1. 組の呼び先（cases.json の commands）を、起動する PATH で command -v（PATH の組）か test -x（絶対パスの組）で解決し、
#    WORKDIR/bin の試験用の入口でなければ何も起動せずに終了 3。知らない組・WORKDIR と合わない組は終了 2
# 2. ループバックのスタブ（tests/replay/stub_server.py）を起動し、obs/current に {case, attempt} を書く
# 3. Claude 本体は普段の HOME とログインのまま、claude --setting-sources project,local で試験プロジェクトから起動する。
#    試行プロセスとその子だけ、PATH の先頭に WORKDIR/bin、ISAC_GLOBAL_DIR は WORKDIR/isac-global、MEMORY_SERVICE_URL はスタブ。
#    ISAC_MEMORY_API_KEY は引き継がない。更新の確認・バックアップ・報告の送信・自動要約を止める
# 4. --output-format が json か stream-json なら、出力をファイルに残さずに読み、抽出だけを obs/claude.jsonl に足す
# --trust-only は組を始めずに（obs/ の記録を作らず）、同じ環境とスタブで対話の Claude を起動するだけ。試験プロジェクトを
# 信頼するときに使う（素の claude で起動すると、Hook が普段の接続先や状態の場所に届くため）。スタブの記録は run/trust-stub.jsonl。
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
if [ "${1:-}" = "--trust-only" ]; then
    trust_only=true
    case_id=""
    shift
elif [ "${1:-}" = "--case" ] && [ -n "${2:-}" ]; then
    case_id="$2"
    shift 2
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
"${PYTHON}" "${STUB}" --routes "${WORKDIR}/stub-routes.json" --log "${stub_log}" > "${urlfile}" 2>/dev/null &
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
    # prepare の印が無い・使い済みなら、begin が断る（終了 2。Claude は起動しない）
    prompt="$("${PYTHON}" "${LIB}" begin "${WORKDIR}" --case "${case_id}" --stub-url "${url}" \
        --launcher "${launcher}" --permission-mode "${pmode}")"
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
exit "${rc}"
