#!/bin/bash
# 3A の実機試験の WORKDIR を作る（Claude 本体は起動しない。本人の ~/.isac・~/.claude・~/.local/bin には触れない）。
#
# 使い方:
#   setup.sh WORKDIR --mode legacy|candidate --allow none|legacy|session-json [--abs]
#   setup.sh WORKDIR prepare --op find|read|report|none     # 旧経路の作り込んだ前提（有効な印）を作り、印を出す
#
# WORKDIR が既にある、$HOME/.isac か $HOME/.claude の下、' か改行を含むときは何も作らずに終了 2。
# 作るもの: project/（git init・.isac.yaml・.claude/settings.json・settings.local.json・.claude/hooks/ の 5 つの入口・
# .claude/trial/observe-bash.sh）、tools/（jq・python3・curl へのリンク）、hook-home/（空。Hook の実行時だけの HOME と CLAUDE_CONFIG_DIR）、isac-global/、bin/、
# obs/、run/、run-claude.sh、cases.json、trial.json、stub-routes.json。手順は README.md。
set -e

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(cd "${HERE}/../.." && pwd -P)"
LIB="${HERE}/trial_lib.py"

usage() {
    echo "使い方: setup.sh WORKDIR --mode legacy|candidate --allow none|legacy|session-json [--abs]" >&2
    echo "        setup.sh WORKDIR prepare --op find|read|report|none" >&2
}

PYTHON="$(command -v python3 || true)"
JQ="$(command -v jq || true)"
if [ -z "${PYTHON}" ] || [ -z "${JQ}" ]; then
    echo "setup.sh: python3 と jq が要る" >&2
    exit 2
fi

[ -n "${1:-}" ] || { usage; exit 2; }
WORKDIR_ARG="$1"
shift

if [ "${1:-}" = "prepare" ]; then
    shift
    [ "${1:-}" = "--op" ] && [ -n "${2:-}" ] || { usage; exit 2; }
    [ -f "${WORKDIR_ARG}/trial.json" ] || { echo "setup.sh: setup.sh で作った WORKDIR ではない" >&2; exit 2; }
    exec "${PYTHON}" "${LIB}" prepare "$(cd "${WORKDIR_ARG}" && pwd -P)" --op "$2"
fi

MODE=""
ALLOW=""
PATH_KIND="path"
while [ "$#" -gt 0 ]; do
    case "$1" in
        --mode) MODE="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --allow) ALLOW="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --abs) PATH_KIND="abs"; shift ;;
        *) usage; exit 2 ;;
    esac
done
case "${MODE}" in legacy|candidate) ;; *) usage; exit 2 ;; esac
case "${ALLOW}" in none|legacy|session-json) ;; *) usage; exit 2 ;; esac

case "${WORKDIR_ARG}" in
    *"'"*|*$'\n'*) echo "setup.sh: WORKDIR に ' や改行を含めない" >&2; exit 2 ;;
esac
if [ -e "${WORKDIR_ARG}" ] || [ -L "${WORKDIR_ARG}" ]; then
    echo "setup.sh: WORKDIR が既にある" >&2
    exit 2
fi
parent="$(dirname "${WORKDIR_ARG}")"
mkdir -p "${parent}"
WORKDIR="$(cd "${parent}" && pwd -P)/$(basename "${WORKDIR_ARG}")"
home_real="$(cd "${HOME:-/nonexistent}" 2>/dev/null && pwd -P || printf '%s' "${HOME:-/nonexistent}")"
for guard in "${HOME}/.isac" "${HOME}/.claude" "${home_real}/.isac" "${home_real}/.claude"; do
    case "${WORKDIR}/" in
        "${guard}/"*) echo "setup.sh: WORKDIR を ~/.isac や ~/.claude の下に置かない" >&2; exit 2 ;;
    esac
done

mkdir -p "${WORKDIR}/project/.claude/hooks" "${WORKDIR}/project/.claude/trial" "${WORKDIR}/hook-home" \
    "${WORKDIR}/isac-global" "${WORKDIR}/bin" "${WORKDIR}/obs" "${WORKDIR}/run" "${WORKDIR}/tools"

# jq・python3・curl へのリンクだけを WORKDIR/tools/ に置き、Hook の PATH にはその場所だけを足す
# （ツールのある場所を丸ごと足すと、そこが ~/.local/bin なら本人の isac-memory-report なども Hook から見えてしまう）
for t in jq python3 curl; do
    p="$(command -v "${t}" || true)"
    case "${p}" in /*) ln -s "${p}" "${WORKDIR}/tools/${t}" ;; esac
done
TOOL_PATH="${WORKDIR}/tools"

# 雛形の @…@ を埋めて置く（値に | や & があっても崩れないよう python で置き換える）
install_tpl() {
    "${PYTHON}" - "$1" "$2" "${WORKDIR}" "${REPO}/.claude/hooks" "${TOOL_PATH}" "${PYTHON}" "${REPO}/bin" "${LIB}" \
        "${REPO}/tests/replay/stub_server.py" <<'PY'
import os, sys
src, dst, workdir, hook_dir, tool_path, python, repo_bin, lib, stub = sys.argv[1:]
text = open(src, encoding="utf-8").read()
for k, v in {"@WORKDIR@": workdir, "@HOOK_DIR@": hook_dir, "@TOOL_PATH@": tool_path, "@PYTHON@": python,
             "@REPO_BIN@": repo_bin, "@LIB@": lib, "@STUB@": stub}.items():
    text = text.replace(k, v)
if text.startswith("#!/usr/bin/env python3"):
    text = "#!" + python + text[len("#!/usr/bin/env python3"):]
with open(dst, "w", encoding="utf-8") as f:
    f.write(text)
os.chmod(dst, 0o755)
PY
}

git -c init.defaultBranch=main init -q "${WORKDIR}/project"
printf '%s\n' "project_id: trial-p03a" > "${WORKDIR}/project/.isac.yaml"
printf '%s\n' "{}" > "${WORKDIR}/project/.claude/settings.local.json"

HOOKS_JSON="$(bash -c 'source <(sed -n "/^isac_hooks_json()/,/^}/p" "$1"); isac_hooks_json' _ "${REPO}/bin/isac")"
printf '%s\n' "${HOOKS_JSON}" | "${PYTHON}" -c '
import json, sys
hooks, allow_kind, out = json.loads(sys.stdin.read()), sys.argv[1], sys.argv[2]
sys.path.insert(0, sys.argv[3])
import trial_lib
hooks["PreToolUse"] = [{"matcher": "Bash", "hooks": [{"type": "command",
    "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/trial/observe-bash.sh", "timeout": 5}]}]
settings = {"permissions": {"allow": trial_lib.ALLOW[allow_kind] + [trial_lib.PROBE_PERMISSION]}, "hooks": hooks}
open(out, "w", encoding="utf-8").write(json.dumps(settings, ensure_ascii=False, indent=2) + "\n")
' "${ALLOW}" "${WORKDIR}/project/.claude/settings.json" "${HERE}"

for h in on-session-start.sh on-auto-summary.sh on-prompt.sh post-edit.sh on-stop-memory-report.sh; do
    install_tpl "${HERE}/hook-entry.sh" "${WORKDIR}/project/.claude/hooks/${h}"
done
install_tpl "${HERE}/observe-bash.sh" "${WORKDIR}/project/.claude/trial/observe-bash.sh"
install_tpl "${HERE}/isac-trial-probe" "${WORKDIR}/bin/isac-trial-probe"
if [ "${MODE}" = "legacy" ]; then
    for c in isac-memory-report isac-curl isac-memory-url; do
        install_tpl "${HERE}/legacy-entry.sh" "${WORKDIR}/bin/${c}"
    done
else
    install_tpl "${HERE}/receiver.py" "${WORKDIR}/bin/isac"
fi
install_tpl "${HERE}/run-claude.sh" "${WORKDIR}/run-claude.sh"
cp "${HERE}/cases.json" "${WORKDIR}/cases.json"
"${PYTHON}" "${LIB}" routes > "${WORKDIR}/stub-routes.json"
"${PYTHON}" -c '
import json, sys
keys = ["workdir", "repo", "mode", "allow", "path_kind", "tool_path"]
open(sys.argv[1], "w", encoding="utf-8").write(json.dumps(dict(zip(keys, sys.argv[2:])), ensure_ascii=False) + "\n")
' "${WORKDIR}/trial.json" "${WORKDIR}" "${REPO}" "${MODE}" "${ALLOW}" "${PATH_KIND}" "${TOOL_PATH}"

echo "作った: ${WORKDIR}（mode=${MODE} allow=${ALLOW} path=${PATH_KIND}）"
