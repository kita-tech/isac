# テストを、流す人の個人の設定から切り離す（シェルのテストが source する）
#
# 本人の設定が入ると、テストが落ちる・本物の環境を書き換える:
# - 環境変数 MEMORY_SERVICE_URL（~/.profile などで本番の URL を入れている人）→ テストが本番に書き込む。
#   そのため、テストの接続先は pytest と同じ ISAC_TEST_URL だけで決める（無ければテスト用の 8200）
# - ~/.isac/config.yaml の memory_api_key・環境変数 ISAC_MEMORY_API_KEY → テスト用の Memory Service に本物のキーが送られ 401
# - 環境変数 NOTION_API_TOKEN・CONTEXT7_API_KEY → isac init が本物の ~/.claude.json の MCP サーバーを登録し直す
#
# 使い方（TEST_DIR を作った後で）:
#   source "$SCRIPT_DIR/tests/_isolate.sh"
#   isac_test_isolate "$TEST_DIR"   # MEMORY_SERVICE_URL・ISAC_GLOBAL_DIR を決め、キーの環境変数を消す

# テスト用の Memory Service の URL（ISAC_TEST_URL → http://localhost:8200。MEMORY_SERVICE_URL は見ない）
isac_test_url() {
    printf '%s\n' "${ISAC_TEST_URL:-http://localhost:8200}"
}

# 本人の設定から切り離す。$1 の下に空の ISAC_GLOBAL_DIR を作る（片付けは $1 を消す側が行う）
isac_test_isolate() {
    local dir="$1"
    unset ISAC_MEMORY_API_KEY NOTION_API_TOKEN CONTEXT7_API_KEY
    MEMORY_SERVICE_URL="$(isac_test_url)"
    export MEMORY_SERVICE_URL
    mkdir -p "${dir}/isac-global"
    ISAC_GLOBAL_DIR="${dir}/isac-global"
    export ISAC_GLOBAL_DIR
    # 記憶の報告の送信役（memory-report-send.sh）を止める（裏で動いて、テストの状態とテスト用の Memory Service を変えないように）
    export ISAC_SKIP_USAGE_SEND=1
}
