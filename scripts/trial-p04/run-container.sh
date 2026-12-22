#!/bin/bash
# 実機試験のコンテナを作って始める。run-container.sh <codex|claude|selftest>（手順は README.md）
# codex・claude: 隔離を確かめてから、人が操作する端末を開く。selftest: ホストもログインも使わず、受け口と serve.sh だけを確かめる。
set -eu
unset CDPATH
fail() {
    printf 'trial-p04 run-container: %s\n' "$1" >&2
    exit 2
}
[ "$#" = 1 ] || fail '使い方: run-container.sh <codex|claude|selftest>'
mode=$1
case "$mode" in codex | claude | selftest) ;; *) fail '使い方: run-container.sh <codex|claude|selftest>' ;; esac
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
client=$(type -P docker) && [[ "$client" = /* ]] || fail 'docker がありません。この組は「未実施」です'

# ここから先はコンテナの中で動く。$1 は渡した場所。check-isolation.sh が 0 のときだけ次へ進む
# 端末を開いた印 opened を置き、終了値は端末のものをそのまま返す（期限切れは timeout の 124）。期限は HUP で切る（対話の bash は TERM を無視する）。
# 最初の bash が終わると、残りのプロセスもコンテナごと消える
# shellcheck disable=SC2016
terminal='
"$1/src/scripts/trial-p04/check-isolation.sh" || exit 2
export TRIAL="$1"
cd "$1/project" || exit 2
echo "隔離を確かめました。4 時間で自動で終わります。手順は scripts/trial-p04/README.md"
echo "2 つ目の端末: docker --host unix:///var/run/docker.sock exec -it ${1##*/} /bin/bash --noprofile --norc"
: > "$1/opened" || exit 2
timeout --foreground -s HUP -k 10 4h /bin/bash --noprofile --norc
'
# shellcheck disable=SC2016
selftest='
"$1/src/scripts/trial-p04/check-isolation.sh" || exit 2
exec timeout 120 python3 -I -S -c "$2" "$1"
'
read -r -d '' handshake <<'PY' || :
import json
import statistics
import subprocess
import sys
import time

trial = sys.argv[1]
tools = trial + "/src/scripts/trial-p04/"
INIT = dict(protocolVersion="2025-11-25", capabilities={}, clientInfo=dict(name="selftest", version="1"))
FIRST = dict(jsonrpc="2.0", id=1, method="initialize", params=INIT)
REST = [dict(jsonrpc="2.0", method="notifications/initialized"), dict(jsonrpc="2.0", id=2, method="tools/list")]


def once() -> float:
    """serve.sh を起動し、tools/list の応答までの秒数を返す。"""
    start = time.monotonic()
    p = subprocess.Popen([tools + "serve.sh"], cwd="/", env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    p.stdin.write(json.dumps(FIRST) + "\n")
    p.stdin.flush()
    version = json.loads(p.stdout.readline())["result"]["protocolVersion"]
    p.stdin.write("".join(json.dumps(x) + "\n" for x in REST))
    p.stdin.flush()
    names = [t["name"] for t in json.loads(p.stdout.readline())["result"]["tools"]]
    seconds = time.monotonic() - start
    rest, _ = p.communicate(timeout=10)
    assert (version, names, rest, p.returncode) == ("2025-11-25", ["memory_find", "memory_read"], "", 0)
    return seconds


stub = subprocess.Popen([sys.executable, "-I", "-S", tools + "stub_adapter.py"], cwd="/", env={}, stdout=subprocess.PIPE, text=True)
try:
    assert stub.stdout.readline().startswith("http://127.0.0.1:")
    times = [once() for _ in range(20)]
finally:
    stub.terminate()
    stopped = stub.wait(10)
# 受け口が正常に止まり、記録の控えと排他がこの場所でも働くこと
counts = subprocess.run([sys.executable, "-I", "-S", tools + "stub_adapter.py", "--summary"], env={}, capture_output=True, text=True, timeout=10)
assert (stopped, counts.returncode) == (0, 0) and counts.stdout.endswith("count me 200 20\nstore-total 0\n")
slow = sum(t > 1 for t in times)
print(f"selftest ok: initialize -> tools/list x{len(times)} median {statistics.median(times):.3f}s max {max(times):.3f}s over-1s {slow}/{len(times)}")
if slow:
    print(f"警告: {slow}/{len(times)} 回が、Codex が最初の一覧を待つ既定の 1 秒を超えました。回数を記録して進みます（README.md の「1 秒を超えたとき」）", file=sys.stderr)
PY

dir= config=
# 端末が開く前に終わったら場所を消す。開いた後は、どう終わっても匿名の記録を残し、片付け方を出す
cleanup() {
    [ -z "$config" ] || rm -rf -- "$config"
    [ -n "$dir" ] || return 0
    [ -e "$dir/opened" ] || { /bin/bash "$here/setup.sh" --clean "$dir"; return; }
    printf '\n匿名の記録は %s にあります。控えたら次で消してください:\n  bash %q --clean %q\n' "$dir" "$here/setup.sh" "$dir"
    printf 'コンテナが残っていないこと（docker --host unix:///var/run/docker.sock ps -a --filter label=isac-trial-p04）も見て、残っていれば先に消してください:\n  docker --host unix:///var/run/docker.sock rm -f %s\n' "${dir##*/}"
}
trap cleanup EXIT
trap 'exit 2' HUP INT TERM
dir=$(/bin/bash "$here/setup.sh") || fail '試験の場所を作れません'
# docker には、空の設定・手元のソケット・空から作った環境だけを渡す。普段の設定（~/.docker）は読まない。
# 読むと、proxies.default が build と run の環境に入り、currentContext や DOCKER_HOST で別の Docker につながり、保存した鍵も使われる
config=$(mktemp -d "${TMPDIR:-/tmp}/isac-p04-docker.XXXXXXXX") || fail '一時の場所を作れません'
docker=(/usr/bin/env -i "HOME=$config" "TMPDIR=$config" PATH=/usr/bin:/bin LANG=C.UTF-8
    "$client" --config "$config" --host unix:///var/run/docker.sock)

# build context は Dockerfile だけ（標準入力）
image="isac-trial-p04:$(id -u)-$(id -g)"
"${docker[@]}" build --build-arg "TRIAL_UID=$(id -u)" --build-arg "TRIAL_GID=$(id -g)" -t "$image" - < "$here/Dockerfile" >&2 ||
    fail 'イメージを作れません。この組は「未実施」です'
# 渡すのは作った場所 1 つだけ。環境変数、普段の HOME、Docker のソケットは渡さない
# --init は使わない（ホストの docker-init が載り、check-isolation.sh の「渡した場所だけ」に合わなくなるため）
# --log-driver none: 端末に出た物（ログインの案内、会話）を Docker の記録に残さない
options=(--rm --log-driver none --cap-drop ALL --security-opt no-new-privileges --pids-limit 1024
    --label isac-trial-p04 --name "${dir##*/}"
    --tmpfs "/home/trial:rw,exec,nosuid,nodev,mode=0700,uid=$(id -u),gid=$(id -g)"
    --mount "type=bind,src=$dir,dst=$dir")
status=0
if [ "$mode" = selftest ]; then
    "${docker[@]}" run "${options[@]}" --network none "$image" /bin/bash -c "$selftest" trial "$dir" "$handshake" || status=$?
    [ "$status" = 0 ] || fail 'selftest が通りません。どちらのホストも「未実施」です'
    exit 0
fi
"${docker[@]}" run "${options[@]}" -it "$image" /bin/bash -c "$terminal" trial "$dir" || status=$?
[ -e "$dir/opened" ] || fail '隔離を確かめられないか、端末を開けません。この組は「未実施」です'
case "$status" in
    0) ;;
    124) printf '\n4 時間の期限で端末を閉じました（終了値 124）。途中の場面は「未実施」です\n' ;;
    *) printf '\n端末は終了値 %s で終わりました（最後のコマンドの値のこともあります）\n' "$status" ;;
esac
exit "$status"
