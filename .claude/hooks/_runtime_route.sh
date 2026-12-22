#!/bin/bash
# Hook が読み込む。経路を決められないときは同じ入力を旧経路へ渡さない。
ISAC_ROUTE_FORMAT_WRITE=1
ISAC_ROUTE_FORMAT_READ="1"

isac_route_hash() {
    local sum
    if command -v sha256sum >/dev/null; then
        sum=$(sha256sum) || return 1
    else
        sum=$(shasum -a 256) || return 1
    fi
    [[ "${sum%% *}" =~ ^[0-9a-f]{64}$ ]] || return 1
    printf '%s' "${sum%% *}"
}

# NUL は Bash の read が捨てる版もある。再構成した行と元のバイト列を照合する。
isac_route_line() {
    local line
    [ -f "$1" ] && [ ! -L "$1" ] && IFS= read -r line < "$1" &&
        printf '%s\n' "$line" | cmp -s - "$1" && printf '%s' "$line"
}

isac_v1_control() {
    local value
    if [ ! -L "$ISAC_GLOBAL_DIR/state" ] && [ ! -L "$ISAC_GLOBAL_DIR/state/runtime" ] &&
        value=$(isac_route_line "$ISAC_GLOBAL_DIR/state/runtime/v1-control" 2>/dev/null) &&
        [[ "$value" =~ ^on\ (initial|[0-9a-f]{32})$ ]]; then
        printf '%s\n' "$value"
    else
        printf 'stopped\n'
    fi
}

# 記録は固定順の 5 行と、後で増える ref の行だけ。値をシェルとして評価しない。
isac_route_read() {
    local format kind base ver gen ref
    [ -f "$record" ] && [ ! -L "$record" ] || return 1
    {
        IFS= read -r format && IFS= read -r kind && IFS= read -r base &&
            IFS= read -r ver && IFS= read -r gen || return 1
        [ "$format" = format=1 ] && [ "$base" = "origin=$origin" ] || return 1
        case "$kind" in
            route=v1)
                [[ "$ver" =~ ^version=[0-9a-f]{64}$ ]] &&
                    [[ "$gen" =~ ^generation=(initial|[0-9a-f]{32})$ ]] || return 1 ;;
            route=legacy|route=v1-paused)
                [ "$ver" = version=- ] && [ "$gen" = generation=- ] || return 1 ;;
            *) return 1 ;;
        esac
        while IFS= read -r ref; do
            [ "$kind" = route=v1 ] && [[ "$ref" =~ ^ref=[0-9a-f]{64}$ ]] || return 1
        done
        [ -z "$ref" ] || return 1
    } < "$record"
    tr -d '\000' < "$record" | cmp -s - "$record" || return 1
    route=${kind#route=}
    version=${ver#version=}
    generation=${gen#generation=}
}

# ソースや current に頼らず、固定版自身の manifest と生成物を調べる。
isac_route_ready() {
    local dir="$runtime/$version" node_version files name hash
    reason='Node 24 以上が必要です'
    command -v node >/dev/null || return 1
    if [ "$1" = startup ] || [ "$event" = AutoSummary ]; then
        node_version=$(node --version) && [[ "$node_version" =~ ^v([0-9]+)\. ]] &&
            [ "${BASH_REMATCH[1]}" -ge 24 ] || return 1
    fi
    reason='配布版を確認できません'
    [ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$dir/manifest.json" ] &&
        [ ! -L "$dir/manifest.json" ] &&
        [ "$(isac_route_hash < "$dir/manifest.json")" = "$version" ] || return 1
    # manifest 自身と 5 生成物以外は隠しファイルも含め拒む。
    [ -r "$dir" ] || return 1
    (shopt -s nullglob dotglob; set -- "$dir"/*; [ "$#" = 6 ]) || return 1
    files=$(jq -er 'select(.format == 1 and
        ([.files[].path] == ["hook-body.mjs","hook.mjs","lock-holder.mjs","sensitive-patterns.json","turn.mjs"]))
        | .files[] | [.path,.sha256] | @tsv' "$dir/manifest.json") || return 1
    while read -r name hash; do
        [ -f "$dir/$name" ] && [ ! -L "$dir/$name" ] &&
            [ "$(isac_route_hash < "$dir/$name")" = "$hash" ] || return 1
    done <<< "$files"
}

# 同じ会話の startup が競合したら先に確定した記録を採る。排他は Node のない端末でも取る。
isac_route_pin() (
    local tmp= version=- generation=- route=legacy reason=
    # ln による一度だけの公開が排他を兼ねる。旧 .pin は参照も削除もしない。
    umask 077
    trap '[ -z "$tmp" ] || rm -f "$tmp"' EXIT
    trap 'exit 1' INT TERM HUP
    [ ! -e "$record" ] && [ ! -L "$record" ] || return 0
    [ "$(isac_v1_control)" = "$control" ] || return 1
    if [ "$mode" = v1 ]; then
        reason='現在の版がありません'
        if [ ! -L "$runtime" ] && version=$(isac_route_line "$runtime/current") && [[ "$version" =~ ^[0-9a-f]{64}$ ]] &&
            isac_route_ready startup; then
            route=v1
            generation=${control#on }
            reason=
        else
            route=v1-paused
            version=-
        fi
    fi
    [ "$(isac_v1_control)" = "$control" ] || return 1
    mkdir -p "$routes" && [ ! -L "$routes" ] || return 1
    tmp=$(mktemp "$routes/.tmp.XXXXXXXX") || return 1
    printf 'format=%s\nroute=%s\norigin=%s\nversion=%s\ngeneration=%s\n' \
        "$ISAC_ROUTE_FORMAT_WRITE" "$route" "$origin" "$version" "$generation" > "$tmp" || return 1
    # 完成した一時ファイルを上書き不可で公開する。競合時は呼び元で勝者を読む。
    [ "$(isac_v1_control)" = "$control" ] || return 1
    ln "$tmp" "$record" || return 0
    if [ -n "$reason" ]; then printf 'ISAC: v1 を休止します。%s。\n' "$reason"; fi
)

isac_route_dispatch() (
    local ISAC_GLOBAL_DIR=${ISAC_GLOBAL_DIR:-$HOME/.isac}
    while [ "$ISAC_GLOBAL_DIR" != / ] && [[ "$ISAC_GLOBAL_DIR" = */ ]]; do
        ISAC_GLOBAL_DIR=${ISAC_GLOBAL_DIR%/}
    done
    [[ "$ISAC_GLOBAL_DIR" = /* ]] || return 0
    local event=$1 input=$2 runtime="$ISAC_GLOBAL_DIR/runtime" state="$ISAC_GLOBAL_DIR/state/runtime"
    local routes="$state/routes" mode=${ISAC_RUNTIME:-legacy} path sid index origin record control
    local route version generation reason
    case " $ISAC_ROUTE_FORMAT_READ " in *" $ISAC_ENTRY_ROUTE_FORMAT "*) ;; *) return 0 ;; esac
    for path in "$ISAC_GLOBAL_DIR" "$ISAC_GLOBAL_DIR/state" "$state" "$routes"; do
        [ ! -L "$path" ] || return 0
        if [ -e "$path" ]; then [ -d "$path" ] && [ -x "$path" ] || return 0; fi
    done
    case "$mode" in
        legacy|v1) ;;
        *) (source "$ISAC_GLOBAL_DIR/hooks/_log.sh" && isac_log route UNKNOWN_RUNTIME) || : ;;
    esac
    if [ "$mode" != v1 ] && [ ! -e "$routes" ] && [ ! -e "$runtime/current" ] &&
        [ ! -L "$runtime/current" ] && [ ! -L "$runtime" ] &&
        { [ ! -e "$runtime" ] || [ -x "$runtime" ]; }; then
        return 1
    fi
    sid=$(printf '%s' "$input" | jq -ser 'select(length == 1) | .[0].session_id |
        strings | select(test("^[A-Za-z0-9_-]{1,128}\\z"))') || return 0
    index=$(printf 'claude-code\n%s' "$sid" | isac_route_hash) || return 0
    record="$routes/$index"
    if [ ! -e "$record" ] && [ ! -L "$record" ]; then
        case "$mode" in
            legacy|v1) ;;
            *) mode=legacy ;;
        esac
        if [ "$event" != SessionStart ] || ! printf '%s' "$input" | jq -e '.source == "startup"' >/dev/null; then
            [ "$mode" = v1 ] && return 0
            return 1
        fi
        control=$(isac_v1_control)
        if [ "$control" = stopped ]; then
            [ "$mode" = v1 ] || return 1
            if [ ! -e "$runtime" ] && [ ! -L "$runtime" ] && [ ! -e "$routes" ] &&
                [ ! -e "$state/v1-control" ] && [ ! -L "$state/v1-control" ]; then
                printf 'ISAC: v1 が未導入です。\n'
            fi
            return 0
        fi
    fi
    [[ "${CLAUDE_PROJECT_DIR:-}" = /* ]] || return 0
    origin=$(CDPATH= cd -P -- "$CLAUDE_PROJECT_DIR" && printf '%s' "$PWD" | isac_route_hash) || return 0
    if [ ! -e "$record" ] && [ ! -L "$record" ]; then
        [ -n "$control" ] && isac_route_pin || return 0
    fi
    isac_route_read || return 0
    [ "$route" != legacy ] || return 1
    control=$(isac_v1_control)
    [ "$control" != stopped ] || return 0
    if [ "$route" = v1-paused ]; then
        [ "$event" != AutoSummary ] || return 1
        return 0
    fi
    [ "$control" = "on $generation" ] || return 0
    [ ! -L "$runtime" ] && isac_route_ready pinned || return 0
    [ "$(isac_v1_control)" = "$control" ] || return 0
    [ "$event" != AutoSummary ] || return 1
    touch -c "$record" || return 0
    printf '%s' "$input" | node "$runtime/$version/hook.mjs" claude "$event" || :
    if [ "$event" = SessionStart ] && [ "$(isac_v1_control)" = "$control" ]; then
        # 子が動き始める前に、このサブシェルで Hook のパイプを切り離す。
        exec </dev/null >/dev/null 2>&1 || return 0
        isac_drain_pending &
        if [ -d "$ISAC_GLOBAL_DIR/state/memory-report/turns" ] && [ "${ISAC_SKIP_USAGE_SEND:-}" != 1 ] &&
            [ ! -L "$ISAC_GLOBAL_DIR/hooks/memory-report-send.sh" ] && [ -f "$ISAC_GLOBAL_DIR/hooks/memory-report-send.sh" ]; then
            nohup bash "$ISAC_GLOBAL_DIR/hooks/memory-report-send.sh" </dev/null >/dev/null 2>&1 &
        fi
    fi
    return 0
)

# SessionStart の後で目印をまとめる。Node の探索・版の検査は目印がある場合だけ。
isac_drain_pending() (
    trap '' HUP
    local state="$ISAC_GLOBAL_DIR/state/runtime" runtime="$ISAC_GLOBAL_DIR/runtime"
    local file line version event=SessionStart reason control seen=" " fallback=no
    [[ "$ISAC_GLOBAL_DIR" = /* ]] && [ ! -L "$ISAC_GLOBAL_DIR" ] && [ ! -L "$runtime" ] &&
        [ ! -L "$state/pending" ] && [ ! -L "$state/pending/v1" ] || return 0
    control=$(isac_v1_control)
    [ "$control" != stopped ] || return 0
    for file in "$state/pending/v1/"*; do
        [[ "${file##*/}" =~ ^[0-9a-f]{64}$ ]] && [ -f "$file" ] && [ ! -L "$file" ] || continue
        IFS= read -r line < "$file" && [[ "$line" =~ ^version=[0-9a-f]{64}$ ]] || continue
        version=${line#version=}
        case "$seen" in *" $version "*) continue ;; esac
        seen="$seen$version "
        [ "$(isac_v1_control)" = "$control" ] || return 0
        if ! isac_route_ready startup; then fallback=yes; continue; fi
        [ "$(isac_v1_control)" = "$control" ] || return 0
        nohup node "$runtime/$version/hook.mjs" drain </dev/null >/dev/null 2>&1 &
    done
    [ "$fallback" = yes ] && version=$(isac_route_line "$runtime/current") &&
        [[ "$version" =~ ^[0-9a-f]{64}$ ]] || return 0
    case "$seen" in *" $version "*) return 0 ;; esac
    [ "$(isac_v1_control)" = "$control" ] && isac_route_ready startup &&
        [ "$(isac_v1_control)" = "$control" ] || return 0
    nohup node "$runtime/$version/hook.mjs" drain </dev/null >/dev/null 2>&1 &
)
