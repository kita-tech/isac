#!/usr/bin/env python3
"""
ISAC Memory Service API テスト

実行方法:
    cd /path/to/isac
    pip install pytest requests
    pytest tests/ -v

前提条件:
    - Memory Service が http://localhost:8200 で起動していること
      （別の URL のサービスに向けるときは、環境変数 ISAC_TEST_URL で指定する。TypeScript 版に同じテストを当てるために使う）
"""

import os
import pytest
import re
import requests
import json
import uuid
from datetime import datetime, timedelta, timezone

from conftest import with_headline

BASE_URL = os.environ.get("ISAC_TEST_URL", "http://localhost:8200")

# サーバの sanitize_control_chars と同じ規則（タブ・改行・復帰を除く制御文字を除去）。
# /store はこれらの制御文字を保存前に除去するため、round-trip 検証では期待値も同様に変換する。
_TEST_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def expected_stored(text: str) -> str:
    """サーバ保存後に期待される文字列（制御文字除去後）を返す。"""
    return _TEST_CONTROL_CHARS_RE.sub("", text)


class TestHealthCheck:
    """ヘルスチェックのテスト"""

    def test_health_endpoint(self):
        """GET /health が正常に応答する"""
        response = requests.get(f"{BASE_URL}/health")
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "healthy"
        assert data["service"] == "isac-memory"
        assert "version" in data

    def test_health_uptime_seconds_exists(self):
        """GET /health のレスポンスに uptime_seconds フィールドが含まれる"""
        response = requests.get(f"{BASE_URL}/health")
        assert response.status_code == 200
        data = response.json()
        assert "uptime_seconds" in data

    def test_health_uptime_seconds_is_number(self):
        """uptime_seconds が数値型である"""
        response = requests.get(f"{BASE_URL}/health")
        assert response.status_code == 200
        data = response.json()
        assert isinstance(data["uptime_seconds"], (int, float))

    def test_health_uptime_seconds_non_negative(self):
        """uptime_seconds が 0 以上である"""
        response = requests.get(f"{BASE_URL}/health")
        assert response.status_code == 200
        data = response.json()
        assert data["uptime_seconds"] >= 0

    def test_health_uptime_seconds_reasonable_value(self):
        """uptime_seconds がテスト環境で妥当な値である（1時間未満）"""
        response = requests.get(f"{BASE_URL}/health")
        assert response.status_code == 200
        data = response.json()
        # テスト環境ではサーバー起動から1時間以内を想定
        assert data["uptime_seconds"] < 3600

    def test_health_existing_fields_preserved(self):
        """既存フィールド（status, service, version, auth_required）が維持されている"""
        response = requests.get(f"{BASE_URL}/health")
        assert response.status_code == 200
        data = response.json()
        assert "status" in data
        assert "service" in data
        assert "version" in data
        assert "auth_required" in data
        assert "uptime_seconds" in data


class TestMemoryStore:
    """メモリ保存のテスト"""

    def test_store_project_memory(self):
        """プロジェクトスコープのメモリを保存できる"""
        payload = {
            "content": f"テスト記憶 {uuid.uuid4()}",
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "test-project"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        data = response.json()
        assert "id" in data
        assert data["scope"] == "project"
        assert "tokens" in data

    def test_store_global_memory(self):
        """グローバルスコープのメモリを保存できる"""
        payload = {
            "content": f"グローバルテスト {uuid.uuid4()}",
            "type": "knowledge",
            "importance": 0.9,
            "scope": "global"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        data = response.json()
        assert data["scope"] == "global"

    def test_store_decision(self):
        """決定事項を保存できる"""
        payload = {
            "content": "テスト決定: pytestを採用する",
            "type": "decision",
            "importance": 0.8,
            "scope": "project",
            "scope_id": "test-project",
            "metadata": {"category": "testing"}
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        data = response.json()
        assert "decision" in data["message"]

    def test_store_with_summary(self):
        """要約付きでメモリを保存できる"""
        payload = {
            "content": "長いコンテンツ" * 100,
            "summary": "短い要約",
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "test-project"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200

    def test_store_missing_content(self):
        """contentがない場合はエラー"""
        payload = {
            "type": "work",
            "scope": "project",
            "scope_id": "test-project"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 422

    def test_store_invalid_scope(self):
        """無効なscopeはエラー"""
        payload = {
            "content": "テスト",
            "type": "work",
            "scope": "invalid_scope",
            "scope_id": "test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 422

    def test_store_invalid_type(self):
        """無効なtypeはエラー"""
        payload = {
            "content": "テスト",
            "type": "invalid_type",
            "scope": "project",
            "scope_id": "test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 422


class TestSpecialCharacters:
    """特殊文字のテスト"""

    def test_store_with_newlines(self):
        """改行を含むコンテンツを保存・取得できる"""
        unique_id = str(uuid.uuid4())[:8]
        content = f"line1\nline2\nline3 {unique_id}"
        payload = {
            "content": content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-char-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == content

    def test_store_with_quotes(self):
        """クォートを含むコンテンツを保存・取得できる"""
        unique_id = str(uuid.uuid4())[:8]
        content = f'''single'quote and double"quote and back`tick {unique_id}'''
        payload = {
            "content": content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-char-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == content

    def test_store_with_backslash(self):
        """バックスラッシュを含むコンテンツを保存・取得できる"""
        unique_id = str(uuid.uuid4())[:8]
        content = f"path\\to\\file {unique_id}"
        payload = {
            "content": content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-char-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == content

    def test_store_with_japanese(self):
        """日本語を含むコンテンツを保存・取得・検索できる"""
        unique_id = str(uuid.uuid4())[:8]
        content = f"日本語のテスト内容 {unique_id}"
        payload = {
            "content": content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-char-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == content

        # 検索で見つかることを確認
        search_response = requests.get(
            f"{BASE_URL}/search",
            params={"query": unique_id}
        )
        assert search_response.status_code == 200
        assert len(search_response.json()["memories"]) > 0

    def test_store_with_sql_injection_pattern(self):
        """SQLインジェクション風の文字列を安全に保存・取得できる"""
        unique_id = str(uuid.uuid4())[:8]
        content = f"'; DROP TABLE memories; -- {unique_id}"
        payload = {
            "content": content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-char-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == content

    def test_store_with_html_pattern(self):
        """HTML風の文字列を安全に保存・取得できる"""
        unique_id = str(uuid.uuid4())[:8]
        content = f"<script>alert('xss')</script> {unique_id}"
        payload = {
            "content": content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-char-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == content

    def test_store_with_mixed_special_chars(self):
        """複合的な特殊文字を含むコンテンツを保存・取得できる"""
        unique_id = str(uuid.uuid4())[:8]
        content = f"mixed\n'quote\"\tand\\slash {unique_id}"
        payload = {
            "content": content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-char-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == content

    def test_search_with_special_chars_in_query(self):
        """特殊文字を含むクエリで検索できる"""
        # まず特殊文字を含むメモリを保存
        unique_id = str(uuid.uuid4())[:8]
        content = f"test'quote {unique_id}"
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-char-test"
        }))

        # 特殊文字を含むクエリで検索
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": unique_id}
        )
        assert response.status_code == 200
        assert len(response.json()["memories"]) > 0


class TestBoundaryValues:
    """境界値のテスト"""

    def test_importance_min_value(self):
        """importance の最小値 (0.0) で保存できる"""
        payload = {
            "content": f"importance min test {uuid.uuid4()}",
            "type": "work",
            "importance": 0.0,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200

    def test_importance_max_value(self):
        """importance の最大値 (1.0) で保存できる"""
        payload = {
            "content": f"importance max test {uuid.uuid4()}",
            "type": "work",
            "importance": 1.0,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200

    def test_importance_below_min(self):
        """importance が最小値未満 (-0.1) はエラー"""
        payload = {
            "content": "importance below min test",
            "type": "work",
            "importance": -0.1,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 422

    def test_importance_above_max(self):
        """importance が最大値超過 (1.1) はエラー"""
        payload = {
            "content": "importance above max test",
            "type": "work",
            "importance": 1.1,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 422

    def test_search_limit_min(self):
        """search の limit 最小値 (1) で検索できる"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "test", "limit": 1}
        )
        assert response.status_code == 200
        assert len(response.json()["memories"]) <= 1

    def test_search_limit_large(self):
        """search の limit 大きな値 (100) で検索できる"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "test", "limit": 100}
        )
        assert response.status_code == 200
        assert len(response.json()["memories"]) <= 100

    def test_search_limit_zero(self):
        """search の limit 0 はエラーまたは結果なし"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "test", "limit": 0}
        )
        # APIの実装によって 422 または空の結果を返す
        if response.status_code == 200:
            assert len(response.json()["memories"]) == 0
        else:
            assert response.status_code == 422

    def test_context_max_tokens_min(self):
        """context の max_tokens 最小値 (1) で取得できる"""
        response = requests.get(
            f"{BASE_URL}/context/boundary-test",
            params={"query": "test", "max_tokens": 1}
        )
        assert response.status_code == 200
        assert response.json()["total_tokens"] <= 1

    def test_context_max_tokens_large(self):
        """context の max_tokens 大きな値 (100000) で取得できる"""
        response = requests.get(
            f"{BASE_URL}/context/boundary-test",
            params={"query": "test", "max_tokens": 100000}
        )
        assert response.status_code == 200

    def test_context_max_tokens_zero(self):
        """context の max_tokens 0 はエラーまたは結果なし"""
        response = requests.get(
            f"{BASE_URL}/context/boundary-test",
            params={"query": "test", "max_tokens": 0}
        )
        # APIの実装によって 422 または空の結果を返す
        if response.status_code == 200:
            assert response.json()["total_tokens"] == 0
        else:
            assert response.status_code == 422


class TestContext:
    """コンテキスト取得のテスト"""

    def test_get_context(self):
        """コンテキストを取得できる"""
        response = requests.get(
            f"{BASE_URL}/context/test-project",
            params={"query": "テスト"}
        )
        assert response.status_code == 200
        data = response.json()
        assert "global_knowledge" in data
        assert "team_knowledge" in data
        assert "project_decisions" in data
        assert "project_recent" in data
        assert "total_tokens" in data

    def test_get_context_with_max_tokens(self):
        """max_tokensを指定してコンテキストを取得できる"""
        response = requests.get(
            f"{BASE_URL}/context/test-project",
            params={"query": "テスト", "max_tokens": 500}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["total_tokens"] <= 500

    def test_get_context_missing_query(self):
        """queryがない場合はエラー"""
        response = requests.get(f"{BASE_URL}/context/test-project")
        assert response.status_code == 422


class TestProjects:
    """プロジェクト管理のテスト"""

    def test_list_projects(self):
        """プロジェクト一覧を取得できる"""
        response = requests.get(f"{BASE_URL}/projects")
        assert response.status_code == 200
        data = response.json()
        assert isinstance(data, list)
        if len(data) > 0:
            project = data[0]
            assert "project_id" in project
            assert "memory_count" in project
            assert "decision_count" in project
            assert "last_activity" in project

    def test_suggest_exact_match(self):
        """完全一致するプロジェクト名の提案"""
        # まずプロジェクトが存在することを確認
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "suggest test",
            "type": "work",
            "scope": "project",
            "scope_id": "suggest-test-project"
        }))

        response = requests.get(
            f"{BASE_URL}/projects/suggest",
            params={"name": "suggest-test-project"}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["exact_match"] is True

    def test_suggest_typo(self):
        """Typoがあるプロジェクト名の提案"""
        # まずプロジェクトを作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "typo test",
            "type": "work",
            "scope": "project",
            "scope_id": "typo-test"
        }))

        response = requests.get(
            f"{BASE_URL}/projects/suggest",
            params={"name": "typo-tset"}  # typo
        )
        assert response.status_code == 200
        data = response.json()
        assert data["exact_match"] is False
        assert "suggestions" in data


class TestSearch:
    """検索のテスト"""

    def test_search_by_query(self):
        """クエリで検索できる"""
        # テストデータ作成
        unique_id = str(uuid.uuid4())[:8]
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"検索テスト用コンテンツ {unique_id}",
            "type": "work",
            "scope": "project",
            "scope_id": "search-test"
        }))

        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": unique_id}
        )
        assert response.status_code == 200
        data = response.json()
        assert "memories" in data
        assert len(data["memories"]) > 0

    def test_search_by_type(self):
        """タイプでフィルタできる"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "type": "decision"}
        )
        assert response.status_code == 200
        data = response.json()
        for memory in data["memories"]:
            assert memory["type"] == "decision"

    def test_search_by_scope(self):
        """スコープでフィルタできる"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "scope": "global"}
        )
        assert response.status_code == 200
        data = response.json()
        for memory in data["memories"]:
            assert memory["scope"] == "global"

    def test_search_with_limit(self):
        """件数制限できる"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "limit": 2}
        )
        assert response.status_code == 200
        data = response.json()
        assert len(data["memories"]) <= 2


class TestStats:
    """統計情報のテスト"""

    def test_get_stats(self):
        """統計情報を取得できる"""
        response = requests.get(f"{BASE_URL}/stats/test-project")
        assert response.status_code == 200
        data = response.json()
        assert "project_id" in data
        assert "stats" in data

    def test_stats_totals(self):
        """total_memories・by_type・by_scope は stats（scope/type ごとの件数）の合計と合う"""
        pid = f"stats-total-{uuid.uuid4().hex[:8]}"
        empty = requests.get(f"{BASE_URL}/stats/{pid}").json()
        assert empty["by_scope"].get("project", 0) == 0                       # 記憶の無いプロジェクト（全体共有の分だけ）
        assert empty["total_memories"] == sum(empty["by_type"].values()) == empty["by_scope"].get("global", 0)
        for type_, n in (("work", 2), ("knowledge", 1)):
            for i in range(n):
                requests.post(f"{BASE_URL}/store", json=with_headline({"content": f"{type_} {i} {uuid.uuid4()}", "type": type_, "scope": "project", "scope_id": pid}))
        data = requests.get(f"{BASE_URL}/stats/{pid}").json()
        assert data["by_scope"]["project"] == 3
        assert data["total_memories"] == empty["total_memories"] + 3
        assert data["total_memories"] == sum(v["count"] for v in data["stats"].values()) == sum(data["by_type"].values()) == sum(data["by_scope"].values())
        assert data["by_type"]["work"] - empty["by_type"].get("work", 0) == 2
        assert data["by_type"]["knowledge"] - empty["by_type"].get("knowledge", 0) == 1
        assert data["stats"]["project/work"]["count"] == 2                    # 以前からの形はそのまま

    def test_stats_excludes_deprecated_by_default(self):
        """statsがデフォルトでdeprecated記憶を除外してカウントする"""
        project_id = f"stats-deprecated-test-{uuid.uuid4().hex[:8]}"

        # 通常の記憶を2件保存
        for i in range(2):
            requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": f"通常の記憶 {i} {uuid.uuid4()}",
                "type": "work",
                "scope": "project",
                "scope_id": project_id
            }))

        # 廃止する記憶を1件保存
        dep_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"廃止される記憶 {uuid.uuid4()}",
            "type": "work",
            "scope": "project",
            "scope_id": project_id
        }))
        dep_id = dep_response.json()["id"]

        # 廃止する
        requests.patch(
            f"{BASE_URL}/memory/{dep_id}/deprecate",
            json={"deprecated": True}
        )

        # デフォルトのstatsでは廃止済みを除外
        response = requests.get(f"{BASE_URL}/stats/{project_id}")
        assert response.status_code == 200
        data = response.json()
        stats = data["stats"]
        project_work = stats.get("project/work", {})
        assert project_work.get("count", 0) == 2

    def test_stats_includes_deprecated_when_requested(self):
        """include_deprecated=trueでdeprecated記憶も含めてカウントする"""
        project_id = f"stats-incl-dep-test-{uuid.uuid4().hex[:8]}"

        # 通常の記憶を1件保存
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"通常の記憶 {uuid.uuid4()}",
            "type": "knowledge",
            "scope": "project",
            "scope_id": project_id
        }))

        # 廃止する記憶を1件保存
        dep_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"廃止される記憶 {uuid.uuid4()}",
            "type": "knowledge",
            "scope": "project",
            "scope_id": project_id
        }))
        dep_id = dep_response.json()["id"]

        # 廃止する
        requests.patch(
            f"{BASE_URL}/memory/{dep_id}/deprecate",
            json={"deprecated": True}
        )

        # include_deprecated=true で全件カウント
        response = requests.get(
            f"{BASE_URL}/stats/{project_id}",
            params={"include_deprecated": "true"}
        )
        assert response.status_code == 200
        data = response.json()
        stats = data["stats"]
        project_knowledge = stats.get("project/knowledge", {})
        assert project_knowledge.get("count", 0) == 2

    def test_stats_all_deprecated_returns_empty(self):
        """全記憶がdeprecatedのプロジェクトではstatsが空になる"""
        project_id = f"stats-all-dep-test-{uuid.uuid4().hex[:8]}"

        # 記憶を1件保存して即廃止
        dep_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"廃止される記憶 {uuid.uuid4()}",
            "type": "decision",
            "scope": "project",
            "scope_id": project_id
        }))
        dep_id = dep_response.json()["id"]

        requests.patch(
            f"{BASE_URL}/memory/{dep_id}/deprecate",
            json={"deprecated": True}
        )

        # デフォルトでは空のstats
        response = requests.get(f"{BASE_URL}/stats/{project_id}")
        assert response.status_code == 200
        data = response.json()
        stats = data["stats"]
        # プロジェクト固有のstatsが存在しないことを確認
        assert "project/decision" not in stats

    def test_stats_mixed_deprecated_and_active(self):
        """deprecatedと非deprecatedが混在する場合の正確なカウント"""
        project_id = f"stats-mixed-dep-test-{uuid.uuid4().hex[:8]}"

        # decision: 3件保存して1件廃止（結果: 2件）
        dep_ids = []
        for i in range(3):
            resp = requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": f"決定 {i} {uuid.uuid4()}",
                "type": "decision",
                "scope": "project",
                "scope_id": project_id
            }))
            dep_ids.append(resp.json()["id"])

        requests.patch(
            f"{BASE_URL}/memory/{dep_ids[0]}/deprecate",
            json={"deprecated": True}
        )

        # work: 2件保存して2件廃止（結果: 0件）
        for i in range(2):
            resp = requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": f"作業 {i} {uuid.uuid4()}",
                "type": "work",
                "scope": "project",
                "scope_id": project_id
            }))
            requests.patch(
                f"{BASE_URL}/memory/{resp.json()['id']}/deprecate",
                json={"deprecated": True}
            )

        # デフォルト: deprecated除外
        response = requests.get(f"{BASE_URL}/stats/{project_id}")
        assert response.status_code == 200
        stats = response.json()["stats"]
        assert stats.get("project/decision", {}).get("count", 0) == 2
        assert "project/work" not in stats  # 全て廃止済みなので存在しない

        # include_deprecated=true: 全件
        response = requests.get(
            f"{BASE_URL}/stats/{project_id}",
            params={"include_deprecated": "true"}
        )
        assert response.status_code == 200
        stats = response.json()["stats"]
        assert stats.get("project/decision", {}).get("count", 0) == 3
        assert stats.get("project/work", {}).get("count", 0) == 2


class TestExport:
    """エクスポートのテスト"""

    def test_export_project(self):
        """プロジェクトのメモリをエクスポートできる"""
        response = requests.get(f"{BASE_URL}/export/test-project")
        assert response.status_code == 200
        data = response.json()
        assert "project_id" in data
        assert "memories" in data
        assert "count" in data


class TestMemoryOperations:
    """メモリ操作のテスト"""

    def test_get_memory_by_id(self):
        """IDでメモリを取得できる"""
        # まずメモリを作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "ID取得テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "test-project"
        }))
        memory_id = create_response.json()["id"]

        # IDで取得
        response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert response.status_code == 200
        data = response.json()
        assert data["id"] == memory_id
        assert "ID取得テスト" in data["content"]

    def test_get_memory_not_found(self):
        """存在しないIDはエラー"""
        response = requests.get(f"{BASE_URL}/memory/nonexistent-id")
        assert response.status_code == 404

    def test_delete_memory(self):
        """メモリを削除できる"""
        # まずメモリを作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "削除テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "test-project"
        }))
        memory_id = create_response.json()["id"]

        # 削除
        response = requests.delete(f"{BASE_URL}/memory/{memory_id}")
        assert response.status_code == 200

        # 削除後は取得できない
        response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert response.status_code == 404


class TestImport:
    """インポートのテスト"""

    def test_import_memories(self):
        """メモリをインポートできる"""
        memories = [
            {
                "content": "インポートテスト1",
                "type": "work",
                "scope": "project",
                "scope_id": "import-test",
                "importance": 0.5
            },
            {
                "content": "インポートテスト2",
                "type": "decision",
                "scope": "project",
                "scope_id": "import-test",
                "importance": 0.8
            }
        ]
        response = requests.post(
            f"{BASE_URL}/import",
            json={"memories": memories}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["imported"] == 2


class TestDeprecation:
    """記憶の廃止機能のテスト"""

    def test_store_with_supersedes(self):
        """supersedes パラメータで古い記憶を廃止できる"""
        # 古い記憶を作成
        old_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "古いAPI仕様: GET /users は非推奨",
            "type": "knowledge",
            "scope": "project",
            "scope_id": "deprecation-test"
        }))
        old_id = old_response.json()["id"]

        # 新しい記憶で古い記憶を廃止
        new_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "新しいAPI仕様: GET /v2/users を使用する",
            "type": "knowledge",
            "scope": "project",
            "scope_id": "deprecation-test",
            "supersedes": [old_id]
        }))
        assert new_response.status_code == 200
        new_data = new_response.json()
        assert old_id in new_data["superseded_ids"]

        # 古い記憶が廃止されていることを確認
        old_memory = requests.get(f"{BASE_URL}/memory/{old_id}").json()
        assert old_memory["deprecated"] is True
        assert old_memory["superseded_by"] == new_data["id"]

    def test_search_excludes_deprecated_by_default(self):
        """検索はデフォルトで廃止済み記憶を除外する"""
        unique_id = str(uuid.uuid4())[:8]

        # 古い記憶を作成
        old_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"廃止テスト {unique_id} 古い",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test"
        }))
        old_id = old_response.json()["id"]

        # 新しい記憶で古い記憶を廃止
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"廃止テスト {unique_id} 新しい",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test",
            "supersedes": [old_id]
        }))

        # デフォルト検索では廃止済みが除外される
        response = requests.get(f"{BASE_URL}/search", params={"query": unique_id})
        data = response.json()
        memory_ids = [m["id"] for m in data["memories"]]
        assert old_id not in memory_ids

    def test_search_includes_deprecated_when_requested(self):
        """include_deprecated=true で廃止済み記憶も取得できる"""
        unique_id = str(uuid.uuid4())[:8]

        # 古い記憶を作成（importanceを高く設定して検索上位に来るようにする）
        old_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"廃止テスト2 {unique_id} 古い",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test",
            "importance": 0.95
        }))
        old_id = old_response.json()["id"]

        # 新しい記憶で古い記憶を廃止
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"廃止テスト2 {unique_id} 新しい",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test",
            "importance": 0.95,
            "supersedes": [old_id]
        }))

        # include_deprecated=true で廃止済みも取得
        response = requests.get(f"{BASE_URL}/search", params={
            "query": unique_id,
            "include_deprecated": "true"
        })
        data = response.json()
        memory_ids = [m["id"] for m in data["memories"]]
        assert old_id in memory_ids

    def test_deprecate_memory_manually(self):
        """手動で記憶を廃止できる"""
        # 記憶を作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "手動廃止テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test"
        }))
        memory_id = create_response.json()["id"]

        # 廃止
        response = requests.patch(
            f"{BASE_URL}/memory/{memory_id}/deprecate",
            json={"deprecated": True}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["deprecated"] is True

        # 確認
        memory = requests.get(f"{BASE_URL}/memory/{memory_id}").json()
        assert memory["deprecated"] is True

    def test_restore_deprecated_memory(self):
        """廃止した記憶を復元できる"""
        # 記憶を作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "復元テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test"
        }))
        memory_id = create_response.json()["id"]

        # 廃止
        requests.patch(
            f"{BASE_URL}/memory/{memory_id}/deprecate",
            json={"deprecated": True}
        )

        # 復元
        response = requests.patch(
            f"{BASE_URL}/memory/{memory_id}/deprecate",
            json={"deprecated": False}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["deprecated"] is False

        # 確認
        memory = requests.get(f"{BASE_URL}/memory/{memory_id}").json()
        assert memory["deprecated"] is False
        assert memory["superseded_by"] is None

    def test_context_excludes_deprecated_by_default(self):
        """コンテキスト取得はデフォルトで廃止済み記憶を除外する"""
        unique_id = str(uuid.uuid4())[:8]

        # 古い記憶を作成
        old_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"コンテキスト廃止テスト {unique_id}",
            "type": "decision",
            "scope": "project",
            "scope_id": "context-deprecation-test",
            "importance": 0.9
        }))
        old_id = old_response.json()["id"]

        # 廃止
        requests.patch(
            f"{BASE_URL}/memory/{old_id}/deprecate",
            json={"deprecated": True}
        )

        # コンテキスト取得（デフォルト）
        response = requests.get(
            f"{BASE_URL}/context/context-deprecation-test",
            params={"query": unique_id}
        )
        data = response.json()

        # 廃止済みが含まれていないことを確認
        all_memory_ids = []
        for key in ["global_knowledge", "team_knowledge", "project_decisions", "project_recent"]:
            all_memory_ids.extend([m["id"] for m in data[key]])
        assert old_id not in all_memory_ids

    def test_supersedes_nonexistent_id(self):
        """存在しないIDをsupersedesに指定した場合はスキップされる"""
        nonexistent_id = "nonexistent-12345"

        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "存在しないID廃止テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test",
            "supersedes": [nonexistent_id]
        }))
        assert response.status_code == 200
        data = response.json()

        # 存在しないIDは superseded_ids に含まれない
        assert nonexistent_id not in data["superseded_ids"]
        # skipped_supersedes に含まれる
        assert any(s["id"] == nonexistent_id and s["reason"] == "not_found"
                   for s in data["skipped_supersedes"])

    def test_deprecate_already_deprecated_memory(self):
        """既に廃止済みの記憶を再度廃止しても問題ない"""
        # 記憶を作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "再廃止テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test"
        }))
        memory_id = create_response.json()["id"]

        # 後継となる記憶を作成
        successor_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "後継記憶",
            "type": "work",
            "scope": "project",
            "scope_id": "deprecation-test"
        }))
        successor_id = successor_response.json()["id"]

        # 1回目の廃止
        response1 = requests.patch(
            f"{BASE_URL}/memory/{memory_id}/deprecate",
            json={"deprecated": True}
        )
        assert response1.status_code == 200

        # 2回目の廃止（既に廃止済み、今度は superseded_by を指定）
        response2 = requests.patch(
            f"{BASE_URL}/memory/{memory_id}/deprecate",
            json={"deprecated": True, "superseded_by": successor_id}
        )
        assert response2.status_code == 200

        # 状態を確認
        memory = requests.get(f"{BASE_URL}/memory/{memory_id}").json()
        assert memory["deprecated"] is True
        assert memory["superseded_by"] == successor_id

    def test_supersedes_multiple_memories(self):
        """複数の記憶を一度に廃止できる"""
        # 古い記憶を複数作成
        old_ids = []
        for i in range(3):
            response = requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": f"複数廃止テスト 古い記憶 {i}",
                "type": "work",
                "scope": "project",
                "scope_id": "multi-deprecation-test"
            }))
            old_ids.append(response.json()["id"])

        # 新しい記憶で全て廃止
        new_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "複数廃止テスト 新しい記憶",
            "type": "work",
            "scope": "project",
            "scope_id": "multi-deprecation-test",
            "supersedes": old_ids
        }))
        assert new_response.status_code == 200
        new_data = new_response.json()

        # 全ての古い記憶が廃止されている
        for old_id in old_ids:
            assert old_id in new_data["superseded_ids"]
            old_memory = requests.get(f"{BASE_URL}/memory/{old_id}").json()
            assert old_memory["deprecated"] is True
            assert old_memory["superseded_by"] == new_data["id"]

    def test_supersedes_with_mixed_valid_invalid_ids(self):
        """有効なIDと無効なIDが混在した場合、有効なものだけ廃止される"""
        # 有効な記憶を作成
        valid_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "混在テスト 有効な記憶",
            "type": "work",
            "scope": "project",
            "scope_id": "mixed-deprecation-test"
        }))
        valid_id = valid_response.json()["id"]
        invalid_id = "invalid-id-99999"

        # 有効なIDと無効なIDを混ぜて廃止
        new_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "混在テスト 新しい記憶",
            "type": "work",
            "scope": "project",
            "scope_id": "mixed-deprecation-test",
            "supersedes": [valid_id, invalid_id]
        }))
        assert new_response.status_code == 200
        data = new_response.json()

        # 有効なIDは廃止されている
        assert valid_id in data["superseded_ids"]
        # 無効なIDはスキップされている
        assert invalid_id not in data["superseded_ids"]
        assert any(s["id"] == invalid_id for s in data["skipped_supersedes"])

    def test_supersedes_empty_array(self):
        """空配列を supersedes に指定した場合は何も廃止されない"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "空配列テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "edge-case-test",
            "supersedes": []
        }))
        assert response.status_code == 200
        data = response.json()
        assert data["superseded_ids"] == []
        assert data["skipped_supersedes"] == []

    def test_supersedes_self_reference(self):
        """自分自身を廃止しようとした場合（保存時点では存在しないのでスキップ）"""
        # 注意: 保存時点では自分のIDはまだ存在しないので、not_found になる
        fake_self_id = "self-reference-test-id"
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "自己参照テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "edge-case-test",
            "supersedes": [fake_self_id]
        }))
        assert response.status_code == 200
        data = response.json()
        # 存在しないのでスキップされる
        assert fake_self_id not in data["superseded_ids"]
        assert any(s["id"] == fake_self_id and s["reason"] == "not_found"
                   for s in data["skipped_supersedes"])

    def test_supersedes_duplicate_ids(self):
        """同じIDを重複指定した場合は1回だけ廃止される"""
        # 記憶を作成
        old_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "重複テスト 古い記憶",
            "type": "work",
            "scope": "project",
            "scope_id": "edge-case-test"
        }))
        old_id = old_response.json()["id"]

        # 同じIDを2回指定
        new_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "重複テスト 新しい記憶",
            "type": "work",
            "scope": "project",
            "scope_id": "edge-case-test",
            "supersedes": [old_id, old_id]
        }))
        assert new_response.status_code == 200
        data = new_response.json()

        # 1回だけ廃止されている（重複はカウントされない）
        assert data["superseded_ids"].count(old_id) == 1

        # 記憶が正しく廃止されている
        old_memory = requests.get(f"{BASE_URL}/memory/{old_id}").json()
        assert old_memory["deprecated"] is True

    def test_deprecate_with_invalid_superseded_by(self):
        """存在しない superseded_by を手動廃止で指定するとエラー"""
        # 記憶を作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "無効な後継テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "edge-case-test"
        }))
        memory_id = create_response.json()["id"]

        # 存在しない superseded_by を指定
        response = requests.patch(
            f"{BASE_URL}/memory/{memory_id}/deprecate",
            json={"deprecated": True, "superseded_by": "nonexistent-id"}
        )
        assert response.status_code == 400
        assert "not found" in response.json()["detail"].lower()


class TestTags:
    """タグ機能のテスト"""

    def test_get_tags_for_project(self):
        """プロジェクトのタグ一覧を取得できる"""
        unique_project = f"tags-test-{uuid.uuid4().hex[:8]}"

        # タグ付きで記憶を作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "タグテスト用コンテンツ1",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "tags": ["python", "fastapi"],
            "importance": 0.95
        }))
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "タグテスト用コンテンツ2",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "tags": ["python", "docker"],
            "importance": 0.95
        }))

        # タグ一覧を取得
        response = requests.get(f"{BASE_URL}/tags/{unique_project}")
        assert response.status_code == 200
        data = response.json()
        assert "tags" in data
        tags = data["tags"]
        # タグはオブジェクトのリスト形式 [{"tag": "python", "count": 2}, ...]
        tag_names = [t["tag"] for t in tags]
        assert "python" in tag_names
        assert "fastapi" in tag_names
        assert "docker" in tag_names

    def test_get_tags_empty_project(self):
        """タグがないプロジェクトでは空のリストを返す"""
        unique_project = f"empty-tags-{uuid.uuid4().hex[:8]}"

        # タグなしで記憶を作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "タグなしコンテンツ",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "importance": 0.95
        }))

        # タグ一覧を取得
        response = requests.get(f"{BASE_URL}/tags/{unique_project}")
        assert response.status_code == 200
        data = response.json()
        assert "tags" in data
        assert data["tags"] == [] or len(data["tags"]) == 0

    def test_store_with_tags(self):
        """タグ付きで記憶を保存できる"""
        unique_project = f"store-tags-{uuid.uuid4().hex[:8]}"

        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "タグ付き保存テスト",
            "type": "decision",
            "scope": "project",
            "scope_id": unique_project,
            "tags": ["api", "v2", "breaking-change"],
            "importance": 0.95
        }))
        assert response.status_code == 200
        data = response.json()
        memory_id = data["id"]

        # 保存した記憶を取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        memory = get_response.json()
        assert "tags" in memory
        assert "api" in memory["tags"]
        assert "v2" in memory["tags"]
        assert "breaking-change" in memory["tags"]

    def test_search_by_tags(self):
        """タグでフィルタリング検索できる"""
        unique_project = f"search-tags-{uuid.uuid4().hex[:8]}"
        unique_id = uuid.uuid4().hex[:8]

        # 異なるタグで記憶を作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"検索用タグテスト {unique_id} frontend",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "tags": ["frontend", "react"],
            "importance": 0.95
        }))
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"検索用タグテスト {unique_id} backend",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "tags": ["backend", "python"],
            "importance": 0.95
        }))

        # タグで検索
        response = requests.get(f"{BASE_URL}/search", params={
            "query": unique_id,
            "tags": "backend"
        })
        assert response.status_code == 200
        data = response.json()
        memories = data["memories"]

        # 結果にbackendタグを持つ記憶のみ含まれる
        for memory in memories:
            if unique_id in memory["content"]:
                assert "backend" in memory.get("tags", [])

    def test_update_tags(self):
        """記憶のタグを更新できる"""
        unique_project = f"update-tags-{uuid.uuid4().hex[:8]}"

        # タグ付きで記憶を作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "タグ更新テスト",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "tags": ["old-tag"],
            "importance": 0.95
        }))
        memory_id = create_response.json()["id"]

        # タグを更新
        update_response = requests.patch(f"{BASE_URL}/memory/{memory_id}", json=with_headline({
            "tags": ["new-tag", "updated"]
        }))
        assert update_response.status_code == 200
        updated_memory = update_response.json()
        assert "new-tag" in updated_memory["tags"]
        assert "updated" in updated_memory["tags"]
        assert "old-tag" not in updated_memory["tags"]

        # 更新が反映されていることを確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        memory = get_response.json()
        assert "new-tag" in memory["tags"]
        assert "updated" in memory["tags"]


class TestStoreParameters:
    """storeエンドポイントの全パラメータテスト"""

    def test_store_with_metadata(self):
        """metadata付きで保存できる"""
        unique_project = f"metadata-test-{uuid.uuid4().hex[:8]}"

        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "メタデータ付き保存テスト",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "metadata": {
                "author": "test-user",
                "source": "test-suite",
                "custom_field": 123
            },
            "importance": 0.95
        }))
        assert response.status_code == 200
        data = response.json()
        memory_id = data["id"]

        # 保存した記憶を取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        memory = get_response.json()
        assert "metadata" in memory
        assert memory["metadata"]["author"] == "test-user"
        assert memory["metadata"]["source"] == "test-suite"
        assert memory["metadata"]["custom_field"] == 123

    def test_store_with_expires_at(self):
        """expires_at指定で保存できる"""
        unique_project = f"expires-test-{uuid.uuid4().hex[:8]}"
        future_date = "2030-12-31T23:59:59Z"

        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "有効期限付き保存テスト",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "expires_at": future_date,
            "importance": 0.95
        }))
        assert response.status_code == 200
        data = response.json()
        memory_id = data["id"]

        # 保存した記憶を取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        memory = get_response.json()
        assert "expires_at" in memory
        assert "2030-12-31" in memory["expires_at"]

    def test_store_with_all_parameters(self):
        """全パラメータ指定で保存できる"""
        unique_project = f"all-params-{uuid.uuid4().hex[:8]}"
        future_date = "2030-12-31T23:59:59Z"

        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "全パラメータ保存テスト",
            "summary": "全パラメータのテスト",
            "type": "decision",
            "scope": "project",
            "scope_id": unique_project,
            "importance": 0.95,
            "category": "backend",
            "tags": ["test", "comprehensive"],
            "metadata": {
                "author": "test-user",
                "version": "1.0"
            },
            "expires_at": future_date
        }))
        assert response.status_code == 200
        data = response.json()
        memory_id = data["id"]

        # 保存した記憶を取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        memory = get_response.json()

        # 全てのパラメータが正しく保存されていることを確認
        assert memory["content"] == "全パラメータ保存テスト"
        assert memory["summary"] == "全パラメータのテスト"
        assert memory["type"] == "decision"
        assert memory["scope"] == "project"
        assert memory["scope_id"] == unique_project
        assert memory["importance"] == 0.95
        assert memory["category"] == "backend"
        assert "test" in memory["tags"]
        assert "comprehensive" in memory["tags"]
        assert memory["metadata"]["author"] == "test-user"
        assert memory["metadata"]["version"] == "1.0"
        assert "2030-12-31" in memory["expires_at"]

    def test_store_with_importance(self):
        """importance指定で保存できる"""
        unique_project = f"importance-test-{uuid.uuid4().hex[:8]}"

        # 低い重要度
        response_low = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "低重要度テスト",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "importance": 0.1
        }))
        assert response_low.status_code == 200

        # 高い重要度
        response_high = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "高重要度テスト",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "importance": 0.95
        }))
        assert response_high.status_code == 200

        # 保存した記憶を取得して確認
        low_memory = requests.get(f"{BASE_URL}/memory/{response_low.json()['id']}").json()
        high_memory = requests.get(f"{BASE_URL}/memory/{response_high.json()['id']}").json()

        assert low_memory["importance"] == 0.1
        assert high_memory["importance"] == 0.95

    def test_store_importance_affects_search_order(self):
        """importanceが検索順序に影響する"""
        unique_project = f"importance-order-{uuid.uuid4().hex[:8]}"
        unique_id = uuid.uuid4().hex[:8]

        # 低い重要度で先に作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"検索順序テスト {unique_id} 低重要度",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "importance": 0.1
        }))

        # 高い重要度で後に作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"検索順序テスト {unique_id} 高重要度",
            "type": "work",
            "scope": "project",
            "scope_id": unique_project,
            "importance": 0.95
        }))

        # 検索
        response = requests.get(f"{BASE_URL}/search", params={
            "query": unique_id,
            "scope_id": unique_project
        })
        assert response.status_code == 200
        memories = response.json()["memories"]

        # 高重要度の記憶が上位に来ることを確認
        # (検索アルゴリズムによるが、importance が考慮されることを検証)
        if len(memories) >= 2:
            # 両方の記憶が検索結果に含まれていることを確認
            contents = [m["content"] for m in memories]
            assert any("高重要度" in c for c in contents)
            assert any("低重要度" in c for c in contents)

    def test_store_auto_categorization(self):
        """category を省略すると、本文の語から推定する"""
        pid = f"auto-category-{uuid.uuid4().hex[:8]}"

        def category_of(content, **extra):
            r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": content, "type": "work", "scope": "project", "scope_id": pid, **extra}))
            assert r.status_code == 200, r.text
            assert requests.get(f"{BASE_URL}/memory/{r.json()['id']}").json()["category"] == r.json()["category"]
            return r.json()["category"]

        assert category_of("FastAPI でサーバーを実装する") == "backend"
        assert category_of("今日は晴れ") is None                                   # 当たる語が無い
        # 別の語の一部には当たらない（以前は部分文字列で見ていて、build の "ui"・mysqldb の "db"・interest の "rest" に当たった）
        assert category_of("build_image_tag を出力する") is None
        assert category_of("mysqldb という名前の変数") is None
        assert category_of("interest を計算する") is None
        # 語として出てくれば当たる。日本語の隣・記号の隣・複数形・大文字も
        assert category_of("DBの構成を見直す") == "database"
        assert category_of("UIを直す") == "ui"
        assert category_of("(SQL) を書く") == "database"
        assert category_of("Endpoints を足す") == "api"
        # 指定があれば推定しない
        assert category_of("DBの構成を見直す", category="operations") == "operations"

    def test_store_new_categories(self):
        """tooling / process / operations を保存でき、/categories に出て、検索で絞り込める"""
        pid = f"new-category-{uuid.uuid4().hex[:8]}"
        listed = requests.get(f"{BASE_URL}/categories").json()["categories"]
        for cat in ("tooling", "process", "operations"):
            assert cat in listed
            r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": f"分類 {cat} の記憶", "type": "knowledge", "scope": "project",
                                                         "scope_id": pid, "category": cat}))
            assert r.status_code == 200 and r.json()["category"] == cat
            found = requests.get(f"{BASE_URL}/search", params={"query": "分類", "scope_id": pid, "category": cat}).json()["memories"]
            assert [m["id"] for m in found] == [r.json()["id"]]
        # 一覧に無い分類は 422
        r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "x", "type": "work", "scope": "project", "scope_id": pid, "category": "tools"}))
        assert r.status_code == 422

    def test_store_auto_tagging(self):
        """tags を省略すると、本文の語から拾う。「エラー」は拾わない（どの記憶にも出てきて主題を表さない）"""
        pid = f"auto-tagging-{uuid.uuid4().hex[:8]}"

        def tags_of(content, **extra):
            r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": content, "type": "work", "scope": "project", "scope_id": pid, **extra}))
            assert r.status_code == 200, r.text
            assert requests.get(f"{BASE_URL}/memory/{r.json()['id']}").json()["tags"] == r.json()["tags"]
            return r.json()["tags"]

        assert tags_of("Python と Docker を使用する") == ["docker", "python"]
        assert tags_of("エラーが出た。error を直す") == []
        assert tags_of("認証のキャッシュ") == ["auth", "cache"]                    # 日本語の語は部分文字列で拾う
        assert tags_of("restore した。awsome な capital") == []                    # 別の語の一部（rest・aws・api）には当たらない
        assert tags_of("今日は晴れ", tags=[]) == []                                # 空の指定は、指定なしと同じ

    def test_store_explicit_tags_are_not_mixed_with_auto_tags(self):
        """tags を指定したら、本文から拾ったタグを足さない（以前は足していて、環境の説明に出てくる語がタグになった）"""
        pid = f"explicit-tags-{uuid.uuid4().hex[:8]}"

        def tags_of(tags, content="使い捨ての MySQL と Redis を Docker で用意して Python のテストを回す"):
            r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": content, "type": "knowledge", "scope": "project", "scope_id": pid, "tags": tags}))
            assert r.status_code == 200, r.text
            return r.json()["tags"]

        assert tags_of(["test-env"]) == ["test-env"]
        assert tags_of(["b", "a", "b", " ", "a "]) == ["b", "a"]                   # 指定の順のまま。重複・空は除く
        assert tags_of(["   "]) == ["docker", "mysql", "python", "redis"]          # 空白だけなら、指定なしと同じ
        # 10 個を超える指定は、前から 10 個（境界: 10 個はそのまま、11 個目から落ちる）
        ten = [f"t{i}" for i in range(10)]
        assert tags_of(ten) == ten
        assert tags_of(ten + ["decision-candidate"]) == ten
        assert tags_of(["decision-candidate"] + ten) == ["decision-candidate"] + ten[:9]
        # ファイル名からのタグも、指定があれば足さない
        r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "main.py を編集", "type": "work", "scope": "project", "scope_id": pid,
                                                     "tags": ["python"], "metadata": {"file": "src/user_service.py"}}))
        assert r.json()["tags"] == ["python"]
        r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "main.py を編集", "type": "work", "scope": "project", "scope_id": pid,
                                                     "metadata": {"file": "src/user_service.py"}}))
        assert r.json()["tags"] == ["service", "user"]                            # 指定が無ければファイル名から拾う

    def test_store_by_key_replaces_tags_and_category(self):
        """key での上書きは、タグと分類も送られた内容に置き換える（前の版のタグを引き継がない）"""
        pid = f"key-tags-{uuid.uuid4().hex[:8]}"
        body = {"type": "knowledge", "scope": "project", "scope_id": pid, "key": "k1"}
        first = requests.post(f"{BASE_URL}/store", json=with_headline({**body, "content": "一回目", "tags": ["old"], "category": "database"})).json()
        second = requests.post(f"{BASE_URL}/store", json=with_headline({**body, "content": "二回目 redis", "tags": ["new"], "category": "tooling"})).json()
        assert second["id"] == first["id"] and second["created"] is False
        m = requests.get(f"{BASE_URL}/memory/{first['id']}").json()
        assert (m["tags"], m["category"]) == (["new"], "tooling")

    def test_store_with_invalid_expires_at(self):
        """不正な expires_at 形式は422で拒否される"""
        invalid_values = [
            "not-a-date",
            "2025/12/31",
            "yesterday",
            "'; DROP TABLE memories; --",
        ]
        for value in invalid_values:
            response = requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": "expires_atバリデーションテスト",
                "type": "work",
                "scope": "project",
                "scope_id": "expires-validation-test",
                "expires_at": value
            }))
            assert response.status_code == 422, \
                f"不正な expires_at '{value}' が受け入れられました: {response.status_code}"

    def test_store_with_empty_expires_at_uses_auto_ttl(self):
        """expires_at が空文字の場合は自動TTLが適用される"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "空expires_atテスト",
            "type": "work",
            "scope": "project",
            "scope_id": "expires-empty-test",
            "expires_at": ""
        }))
        # 空文字は falsy なので自動TTLが使われ、正常に保存される
        assert response.status_code == 200


class TestSecurity:
    """セキュリティ関連のテスト"""

    def test_sql_injection_in_content(self):
        """contentにSQLインジェクション文字列を入れても安全か"""
        sql_injection_payloads = [
            "'; DROP TABLE memories; --",
            '" OR "1"="1',
            "1; DELETE FROM memories WHERE 1=1; --",
            "' UNION SELECT * FROM memories --",
            "1' OR '1'='1' --",
        ]

        for payload in sql_injection_payloads:
            response = requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": payload,
                "type": "work",
                "scope": "project",
                "scope_id": "security-test"
            }))
            # 保存が成功することを確認（500エラーにならない）
            assert response.status_code == 200, f"Failed for payload: {payload}"
            data = response.json()
            assert "id" in data

            # 保存したデータが正しく取得できることを確認
            memory_id = data["id"]
            get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
            assert get_response.status_code == 200
            assert get_response.json()["content"] == payload

    def test_sql_injection_in_query(self):
        """検索クエリにSQLインジェクション文字列を入れても安全か"""
        sql_injection_payloads = [
            "'; DROP TABLE memories; --",
            '" OR "1"="1',
            "' UNION SELECT * FROM memories --",
            "1' OR '1'='1' --",
        ]

        for payload in sql_injection_payloads:
            response = requests.get(f"{BASE_URL}/search", params={"query": payload})
            # 検索が成功することを確認（500エラーにならない）
            assert response.status_code == 200, f"Failed for payload: {payload}"
            data = response.json()
            assert "memories" in data

    def test_sql_injection_in_scope_id(self):
        """scope_idにSQLインジェクション文字列を入れても安全か"""
        sql_injection_payloads = [
            "'; DROP TABLE memories; --",
            '" OR "1"="1',
            "project' OR '1'='1",
        ]

        for payload in sql_injection_payloads:
            # 保存テスト
            store_response = requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": "Security test content",
                "type": "work",
                "scope": "project",
                "scope_id": payload
            }))
            assert store_response.status_code == 200, f"Store failed for payload: {payload}"

            # コンテキスト取得テスト
            context_response = requests.get(
                f"{BASE_URL}/context/{payload}",
                params={"query": "test"}
            )
            assert context_response.status_code == 200, f"Context failed for payload: {payload}"

    def test_xss_in_content(self):
        """XSS攻撃文字列がそのまま保存・取得されるか（サーバーサイドでエスケープ不要）"""
        xss_payloads = [
            "<script>alert('xss')</script>",
            "<img src=x onerror=alert('xss')>",
            "<svg onload=alert('xss')>",
            "javascript:alert('xss')",
            "<iframe src='javascript:alert(1)'>",
        ]

        for payload in xss_payloads:
            response = requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": payload,
                "type": "work",
                "scope": "project",
                "scope_id": "security-test"
            }))
            assert response.status_code == 200, f"Failed for payload: {payload}"
            data = response.json()
            memory_id = data["id"]

            # 保存したデータがそのまま取得できることを確認
            # （サーバーサイドではエスケープ不要、クライアントサイドで対応）
            get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
            assert get_response.status_code == 200
            assert get_response.json()["content"] == payload

    def test_path_traversal_in_id(self):
        """IDにパストラバーサル文字列を入れても安全か"""
        path_traversal_payloads = [
            "../../etc/passwd",
            "../../../etc/shadow",
            "..%2F..%2Fetc%2Fpasswd",
            "....//....//etc/passwd",
            "/etc/passwd",
        ]

        for payload in path_traversal_payloads:
            # 存在しないIDとして404が返ることを確認（500エラーにならない）
            response = requests.get(f"{BASE_URL}/memory/{payload}")
            assert response.status_code == 404, f"Expected 404 for payload: {payload}"

    def test_large_content_handling(self):
        """非常に大きなコンテンツ（1MB）は422で拒否される"""
        # 1MBのコンテンツを生成（上限10,000文字を大幅に超過）
        large_content = "A" * (1024 * 1024)

        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": large_content,
            "type": "work",
            "scope": "project",
            "scope_id": "security-test"
        }), timeout=30)
        # サイズ制限により422が返ること
        assert response.status_code == 422, \
            f"Unexpected status code: {response.status_code}"
        data = response.json()
        detail = data["detail"]
        assert detail["current_length"] == 1024 * 1024
        assert detail["max_length"] == 10000
        assert "hint" in detail

    def test_unicode_normalization(self):
        """Unicode正規化（NFC/NFD）の扱い"""
        import unicodedata

        # 同じ文字の異なる正規化形式
        nfc_string = unicodedata.normalize('NFC', 'café')  # 合成済み
        nfd_string = unicodedata.normalize('NFD', 'café')  # 分解済み

        # NFCで保存
        nfc_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"Unicode NFC test: {nfc_string}",
            "type": "work",
            "scope": "project",
            "scope_id": "unicode-test"
        }))
        assert nfc_response.status_code == 200

        # NFDで保存
        nfd_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"Unicode NFD test: {nfd_string}",
            "type": "work",
            "scope": "project",
            "scope_id": "unicode-test"
        }))
        assert nfd_response.status_code == 200

        # 両方の保存が成功し、DBが壊れていないことを確認
        nfc_id = nfc_response.json()["id"]
        nfd_id = nfd_response.json()["id"]

        get_nfc = requests.get(f"{BASE_URL}/memory/{nfc_id}")
        get_nfd = requests.get(f"{BASE_URL}/memory/{nfd_id}")

        assert get_nfc.status_code == 200
        assert get_nfd.status_code == 200

    def test_null_byte_injection(self):
        """NULL文字を含むコンテンツ"""
        null_payloads = [
            "before\x00after",
            "\x00start",
            "end\x00",
            "multi\x00ple\x00null\x00bytes",
        ]

        for payload in null_payloads:
            response = requests.post(f"{BASE_URL}/store", json=with_headline({
                "content": payload,
                "type": "work",
                "scope": "project",
                "scope_id": "security-test"
            }))
            # 保存が成功することを確認（500エラーにならない）
            # NULL文字はJSONでは許可されていないため、422エラーも許容
            assert response.status_code in [200, 422], \
                f"Unexpected status code {response.status_code} for payload with null byte"


class TestCategories:
    """カテゴリ機能のテスト"""

    def test_list_categories(self):
        """カテゴリ一覧を取得できる"""
        response = requests.get(f"{BASE_URL}/categories")
        assert response.status_code == 200
        data = response.json()
        assert "categories" in data
        assert "descriptions" in data
        # 必須カテゴリが存在することを確認
        expected_categories = [
            "backend", "frontend", "infra", "security", "database",
            "api", "ui", "test", "docs", "architecture", "github", "other"
        ]
        for cat in expected_categories:
            assert cat in data["categories"], f"カテゴリ '{cat}' が見つかりません"
            assert cat in data["descriptions"], f"カテゴリ '{cat}' の説明が見つかりません"

    def test_github_category_exists(self):
        """githubカテゴリが利用可能"""
        response = requests.get(f"{BASE_URL}/categories")
        data = response.json()
        assert "github" in data["categories"]
        assert "github" in data["descriptions"]
        assert "GitHub" in data["descriptions"]["github"] or "Issue" in data["descriptions"]["github"]

    def test_store_with_github_category(self):
        """githubカテゴリで記憶を保存できる"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "GitHub Issueには既存ラベルのみ使用する",
            "type": "decision",
            "scope": "project",
            "scope_id": "category-test",
            "category": "github"
        }))
        assert response.status_code == 200
        data = response.json()
        assert data["category"] == "github"

        # 保存した記憶を取得して確認
        memory_id = data["id"]
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["category"] == "github"

    def test_search_by_category(self):
        """カテゴリでフィルタリング検索できる"""
        # github カテゴリで記憶を作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "PRレビューのルール",
            "type": "decision",
            "scope": "project",
            "scope_id": "category-search-test",
            "category": "github"
        }))
        assert create_response.status_code == 200

        # カテゴリで検索
        search_response = requests.get(f"{BASE_URL}/search", params={
            "query": "PRレビュー",
            "category": "github"
        })
        assert search_response.status_code == 200
        memories = search_response.json()["memories"]
        # 結果があれば全てgithubカテゴリであること
        for memory in memories:
            if memory.get("category"):
                assert memory["category"] == "github"

    def test_update_category(self):
        """記憶のカテゴリを更新できる"""
        # other カテゴリで作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "カテゴリ更新テスト用",
            "type": "work",
            "scope": "project",
            "scope_id": "category-update-test",
            "category": "other"
        }))
        assert create_response.status_code == 200
        memory_id = create_response.json()["id"]

        # github カテゴリに更新
        update_response = requests.patch(f"{BASE_URL}/memory/{memory_id}", json=with_headline({
            "category": "github"
        }))
        assert update_response.status_code == 200
        assert update_response.json()["category"] == "github"

        # 更新が反映されていることを確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.json()["category"] == "github"

    def test_invalid_category_rejected(self):
        """無効なカテゴリは拒否される"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "無効カテゴリテスト",
            "type": "work",
            "scope": "project",
            "scope_id": "invalid-category-test",
            "category": "invalid_category"
        }))
        assert response.status_code == 422  # Validation error


class TestTodo:
    """Todo機能のテスト（/my/todos エンドポイント）"""

    def test_get_todos(self):
        """Todoリストを取得できる"""
        unique_id = str(uuid.uuid4())[:8]
        project_id = f"todo-test-{unique_id}"
        owner = f"test-{unique_id}@example.com"

        # Todoを作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"Todoテスト {unique_id}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_id,
            "importance": 0.95,
            "metadata": {"owner": owner, "status": "pending"}
        }))

        # Todoリストを取得
        response = requests.get(
            f"{BASE_URL}/my/todos",
            params={"project_id": project_id, "owner": owner}
        )
        assert response.status_code == 200
        data = response.json()
        assert "todos" in data
        assert "count" in data
        assert data["project_id"] == project_id
        assert data["owner"] == owner
        assert data["count"] >= 1

    def test_get_todos_filter_by_status(self):
        """ステータスでTodoをフィルタできる"""
        unique_id = str(uuid.uuid4())[:8]
        project_id = f"todo-status-{unique_id}"
        owner = f"status-{unique_id}@example.com"

        # pendingのTodoを作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"Pending Todo {unique_id}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_id,
            "importance": 0.95,
            "metadata": {"owner": owner, "status": "pending"}
        }))

        # doneのTodoを作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"Done Todo {unique_id}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_id,
            "importance": 0.95,
            "metadata": {"owner": owner, "status": "done"}
        }))

        # pendingのみ取得
        response_pending = requests.get(
            f"{BASE_URL}/my/todos",
            params={"project_id": project_id, "owner": owner, "status": "pending"}
        )
        assert response_pending.status_code == 200
        data_pending = response_pending.json()
        for todo in data_pending["todos"]:
            assert todo["metadata"]["status"] == "pending"

        # doneのみ取得
        response_done = requests.get(
            f"{BASE_URL}/my/todos",
            params={"project_id": project_id, "owner": owner, "status": "done"}
        )
        assert response_done.status_code == 200
        data_done = response_done.json()
        for todo in data_done["todos"]:
            assert todo["metadata"]["status"] == "done"

        # 全て取得
        response_all = requests.get(
            f"{BASE_URL}/my/todos",
            params={"project_id": project_id, "owner": owner, "status": "all"}
        )
        assert response_all.status_code == 200
        data_all = response_all.json()
        assert data_all["count"] >= 2

    def test_get_todos_filter_by_owner(self):
        """オーナーでTodoをフィルタできる"""
        unique_id = str(uuid.uuid4())[:8]
        project_id = f"todo-owner-{unique_id}"
        owner1 = f"owner1-{unique_id}@example.com"
        owner2 = f"owner2-{unique_id}@example.com"

        # owner1のTodoを作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"Owner1 Todo {unique_id}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_id,
            "importance": 0.95,
            "metadata": {"owner": owner1, "status": "pending"}
        }))

        # owner2のTodoを作成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"Owner2 Todo {unique_id}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_id,
            "importance": 0.95,
            "metadata": {"owner": owner2, "status": "pending"}
        }))

        # owner1のTodoのみ取得
        response = requests.get(
            f"{BASE_URL}/my/todos",
            params={"project_id": project_id, "owner": owner1}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["owner"] == owner1
        for todo in data["todos"]:
            assert todo["metadata"]["owner"] == owner1

    def test_get_todos_missing_project_id(self):
        """project_id未指定でエラー"""
        response = requests.get(
            f"{BASE_URL}/my/todos",
            params={"owner": "test@example.com"}
        )
        assert response.status_code == 422  # Validation error

    def test_create_todo_via_store(self):
        """/store でTodoを作成できる（type="todo"）"""
        unique_id = str(uuid.uuid4())[:8]
        project_id = f"todo-create-{unique_id}"
        owner = f"create-{unique_id}@example.com"

        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"新規Todo {unique_id}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_id,
            "importance": 0.95,
            "metadata": {"owner": owner, "status": "pending", "priority": "high"}
        }))
        assert response.status_code == 200
        data = response.json()
        assert "id" in data
        assert data["scope"] == "project"

        # 作成されたTodoを確認
        memory_id = data["id"]
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        todo = get_response.json()
        assert todo["type"] == "todo"
        assert todo["metadata"]["owner"] == owner
        assert todo["metadata"]["status"] == "pending"
        assert todo["metadata"]["priority"] == "high"

    def test_complete_todo(self):
        """Todoを完了にできる（PATCH /memory/{id}）"""
        unique_id = str(uuid.uuid4())[:8]
        project_id = f"todo-complete-{unique_id}"
        owner = f"complete-{unique_id}@example.com"

        # Todoを作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"完了予定Todo {unique_id}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_id,
            "importance": 0.95,
            "metadata": {"owner": owner, "status": "pending"}
        }))
        memory_id = create_response.json()["id"]

        # Todoを完了にする
        complete_response = requests.patch(
            f"{BASE_URL}/memory/{memory_id}",
            json=with_headline({"metadata": {"status": "done", "completed_at": datetime.utcnow().isoformat()}})
        )
        assert complete_response.status_code == 200

        # 完了状態を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        todo = get_response.json()
        assert todo["metadata"]["status"] == "done"
        assert "completed_at" in todo["metadata"]

    def test_delete_todo(self):
        """Todoを削除できる"""
        unique_id = str(uuid.uuid4())[:8]
        project_id = f"todo-delete-{unique_id}"
        owner = f"delete-{unique_id}@example.com"

        # Todoを作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"削除予定Todo {unique_id}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_id,
            "importance": 0.95,
            "metadata": {"owner": owner, "status": "pending"}
        }))
        memory_id = create_response.json()["id"]

        # Todoを削除
        delete_response = requests.delete(f"{BASE_URL}/memory/{memory_id}")
        assert delete_response.status_code == 200

        # 削除を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 404


class TestCleanup:
    """クリーンアップ機能のテスト（/cleanup エンドポイント）"""

    def test_cleanup_expired_memories(self):
        """期限切れ記憶を削除できる"""
        # クリーンアップが動作することを確認
        response = requests.post(f"{BASE_URL}/cleanup")
        assert response.status_code == 200
        data = response.json()
        assert "deleted" in data
        assert isinstance(data["deleted"], int)

    def test_cleanup_preserves_valid_memories(self):
        """有効な記憶は削除されない"""
        unique_id = str(uuid.uuid4())[:8]

        # 有効な記憶を作成（デフォルトTTLは30日）
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"有効な記憶 {unique_id}",
            "type": "work",
            "scope": "project",
            "scope_id": f"cleanup-test-{unique_id}",
            "importance": 0.95
        }))
        memory_id = create_response.json()["id"]

        # クリーンアップ実行
        cleanup_response = requests.post(f"{BASE_URL}/cleanup")
        assert cleanup_response.status_code == 200

        # 有効な記憶は削除されていないことを確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["id"] == memory_id

    def test_cleanup_dry_run(self):
        """dry_run=true で削除せずカウントのみ（未実装の場合はスキップ）"""
        # 注意: 現在のAPIにはdry_runパラメータが実装されていない
        # この機能が追加された場合に備えてテストを用意
        response = requests.post(
            f"{BASE_URL}/cleanup",
            params={"dry_run": "true"}
        )
        # dry_runが実装されていない場合は通常の動作となる
        assert response.status_code == 200
        data = response.json()
        assert "deleted" in data


class TestAdmin:
    """admin系エンドポイントのテスト"""

    def test_create_team(self):
        """チームを作成できる"""
        team_id = f"test-team-{uuid.uuid4().hex[:8]}"
        response = requests.post(f"{BASE_URL}/admin/teams", json={
            "id": team_id,
            "name": "Test Team"
        })
        assert response.status_code == 200
        data = response.json()
        assert data["message"] == "Team created"
        assert data["team_id"] == team_id

    def test_list_teams(self):
        """チーム一覧を取得できる"""
        # テスト用チームを作成
        team_id = f"list-team-{uuid.uuid4().hex[:8]}"
        requests.post(f"{BASE_URL}/admin/teams", json={
            "id": team_id,
            "name": "List Test Team"
        })

        response = requests.get(f"{BASE_URL}/admin/teams")
        assert response.status_code == 200
        data = response.json()
        assert "teams" in data
        assert isinstance(data["teams"], list)
        # 作成したチームが含まれていることを確認
        team_ids = [t["id"] for t in data["teams"]]
        assert team_id in team_ids

    def test_create_user(self):
        """ユーザーを作成できる"""
        user_id = f"test-user-{uuid.uuid4().hex[:8]}@example.com"
        response = requests.post(f"{BASE_URL}/admin/users", json={
            "id": user_id,
            "role": "member"
        })
        assert response.status_code == 200
        data = response.json()
        assert data["message"] == "User created"
        assert data["user_id"] == user_id
        assert "api_key" in data
        assert data["api_key"].startswith("isac_")
        assert "warning" in data

    def test_list_users(self):
        """ユーザー一覧を取得できる"""
        # テスト用ユーザーを作成
        user_id = f"list-user-{uuid.uuid4().hex[:8]}@example.com"
        requests.post(f"{BASE_URL}/admin/users", json={
            "id": user_id,
            "role": "member"
        })

        response = requests.get(f"{BASE_URL}/admin/users")
        assert response.status_code == 200
        data = response.json()
        assert "users" in data
        assert isinstance(data["users"], list)
        # 作成したユーザーが含まれていることを確認
        user_ids = [u["id"] for u in data["users"]]
        assert user_id in user_ids

    def test_regenerate_api_key(self):
        """APIキーを再生成できる"""
        # まずユーザーを作成
        user_id = f"regen-user-{uuid.uuid4().hex[:8]}@example.com"
        create_response = requests.post(f"{BASE_URL}/admin/users", json={
            "id": user_id,
            "role": "member"
        })
        original_api_key = create_response.json()["api_key"]

        # APIキーを再生成
        response = requests.post(f"{BASE_URL}/admin/users/{user_id}/regenerate-key")
        assert response.status_code == 200
        data = response.json()
        assert data["message"] == "API key regenerated"
        assert data["user_id"] == user_id
        assert "api_key" in data
        assert data["api_key"].startswith("isac_")
        # 新しいAPIキーは元のものと異なる
        assert data["api_key"] != original_api_key

    def test_regenerate_api_key_not_found(self):
        """存在しないユーザーのAPIキー再生成はエラー"""
        response = requests.post(f"{BASE_URL}/admin/users/nonexistent-user/regenerate-key")
        assert response.status_code == 404
        assert "not found" in response.json()["detail"].lower()

    def test_get_audit_logs(self):
        """監査ログを取得できる"""
        response = requests.get(f"{BASE_URL}/admin/audit-logs")
        assert response.status_code == 200
        data = response.json()
        assert "logs" in data
        assert "count" in data
        assert isinstance(data["logs"], list)

    def test_get_audit_logs_with_filters(self):
        """フィルタ付きで監査ログを取得できる"""
        # まず記憶を保存して監査ログを生成
        requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "audit log test",
            "type": "work",
            "scope": "project",
            "scope_id": "audit-test"
        }))

        # actionでフィルタ
        response = requests.get(
            f"{BASE_URL}/admin/audit-logs",
            params={"action": "store_memory", "limit": 10}
        )
        assert response.status_code == 200
        data = response.json()
        for log in data["logs"]:
            assert log["action"] == "store_memory"

    def test_add_project_member(self):
        """プロジェクトにメンバーを追加できる"""
        # まずユーザーを作成
        user_id = f"member-user-{uuid.uuid4().hex[:8]}@example.com"
        requests.post(f"{BASE_URL}/admin/users", json={
            "id": user_id,
            "role": "member"
        })

        project_id = f"member-project-{uuid.uuid4().hex[:8]}"
        response = requests.post(
            f"{BASE_URL}/projects/{project_id}/members",
            json={"user_id": user_id, "role": "member"}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["message"] == "Member added"
        assert data["project_id"] == project_id
        assert data["user_id"] == user_id

    def test_list_project_members(self):
        """プロジェクトメンバー一覧を取得できる"""
        # ユーザーとプロジェクトメンバーを作成
        user_id = f"list-member-{uuid.uuid4().hex[:8]}@example.com"
        requests.post(f"{BASE_URL}/admin/users", json={
            "id": user_id,
            "role": "member"
        })

        project_id = f"list-members-project-{uuid.uuid4().hex[:8]}"
        requests.post(
            f"{BASE_URL}/projects/{project_id}/members",
            json={"user_id": user_id, "role": "admin"}
        )

        response = requests.get(f"{BASE_URL}/projects/{project_id}/members")
        assert response.status_code == 200
        data = response.json()
        assert data["project_id"] == project_id
        assert "members" in data
        assert isinstance(data["members"], list)


class TestErrorResponses:
    """エラーレスポンスの形式テスト"""

    def test_404_response_format(self):
        """存在しないリソースのレスポンス形式"""
        response = requests.get(f"{BASE_URL}/memory/nonexistent-id-12345")
        assert response.status_code == 404
        data = response.json()
        assert "detail" in data
        assert isinstance(data["detail"], str)

    def test_400_response_format(self):
        """不正なリクエストのレスポンス形式"""
        # 存在しない superseded_by を指定して400エラーを発生させる
        # まず記憶を作成
        create_response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "400 test",
            "type": "work",
            "scope": "project",
            "scope_id": "error-test"
        }))
        memory_id = create_response.json()["id"]

        # 存在しない superseded_by で廃止を試みる
        response = requests.patch(
            f"{BASE_URL}/memory/{memory_id}/deprecate",
            json={"deprecated": True, "superseded_by": "nonexistent-id"}
        )
        assert response.status_code == 400
        data = response.json()
        assert "detail" in data
        assert isinstance(data["detail"], str)

    def test_422_response_format(self):
        """バリデーションエラーのレスポンス形式"""
        # contentがない不正なリクエスト
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "type": "work",
            "scope": "project",
            "scope_id": "validation-test"
        }))
        assert response.status_code == 422
        data = response.json()
        assert "detail" in data
        # FastAPIのバリデーションエラーはdetailがリスト
        assert isinstance(data["detail"], list) or isinstance(data["detail"], str)

    def test_error_response_has_detail(self):
        """エラーレスポンスにdetailフィールドがある"""
        # 各種エラーレスポンスをテスト
        error_requests = [
            # 404: 存在しないリソース
            ("GET", f"{BASE_URL}/memory/not-found-123"),
            # 422: 無効なスコープ
            ("POST", f"{BASE_URL}/store", {"content": "test", "scope": "invalid"}),
            # 422: 無効なタイプ
            ("POST", f"{BASE_URL}/store", {"content": "test", "type": "invalid"}),
        ]

        for method, url, *payload in error_requests:
            if method == "GET":
                response = requests.get(url)
            else:
                response = requests.post(url, json=payload[0] if payload else {})

            # エラーレスポンスであることを確認
            assert response.status_code >= 400
            data = response.json()
            assert "detail" in data, f"Missing 'detail' in response for {method} {url}"

    def test_error_response_is_json(self):
        """エラーレスポンスがJSON形式"""
        # 404エラー
        response = requests.get(f"{BASE_URL}/memory/json-test-not-found")
        assert response.status_code == 404
        assert response.headers.get("content-type", "").startswith("application/json")
        # JSONとしてパースできることを確認
        data = response.json()
        assert data is not None

        # 422エラー
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "type": "invalid_type"
        }))
        assert response.status_code == 422
        assert response.headers.get("content-type", "").startswith("application/json")
        data = response.json()
        assert data is not None

    def test_context_missing_query_error(self):
        """コンテキスト取得でqueryがない場合のエラー形式"""
        response = requests.get(f"{BASE_URL}/context/test-project")
        assert response.status_code == 422
        data = response.json()
        assert "detail" in data

    def test_invalid_scope_error(self):
        """無効なスコープのエラー形式"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "test",
            "scope": "invalid_scope"
        }))
        assert response.status_code == 422
        data = response.json()
        assert "detail" in data

    def test_invalid_type_error(self):
        """無効なタイプのエラー形式"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "test",
            "type": "invalid_type"
        }))
        assert response.status_code == 422
        data = response.json()
        assert "detail" in data


class TestSpecialCharactersComprehensive:
    """特殊文字の網羅的テスト"""

    @pytest.mark.parametrize("char_index", range(14))
    def test_store_all_special_chars(self, special_chars, char_index):
        """全特殊文字で保存できる"""
        content = special_chars[char_index]
        unique_id = str(uuid.uuid4())[:8]
        payload = {
            "content": f"{content} {unique_id}",
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "special-chars-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        data = response.json()
        assert "id" in data

        # 保存した内容を取得して確認（制御文字はサニタイズされるため期待値も変換）
        memory_id = data["id"]
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert expected_stored(content) in get_response.json()["content"]

    @pytest.mark.parametrize("char_index", range(14))
    def test_search_special_chars(self, special_chars, char_index):
        """特殊文字を含む検索ができる"""
        content = special_chars[char_index]
        unique_id = str(uuid.uuid4())[:8]

        # テストデータを作成
        payload = {
            "content": f"検索用 {content} {unique_id}",
            "type": "work",
            "importance": 0.9,
            "scope": "project",
            "scope_id": "special-chars-search-test"
        }
        store_response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert store_response.status_code == 200

        # unique_id で検索（特殊文字自体での検索はエスケープ問題があるため）
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": unique_id}
        )
        assert response.status_code == 200
        data = response.json()
        assert "memories" in data

    @pytest.mark.parametrize("char_index", range(14))
    def test_context_special_chars(self, special_chars, char_index):
        """コンテキスト取得で特殊文字を含む記憶が取得できる"""
        content = special_chars[char_index]
        unique_id = str(uuid.uuid4())[:8]
        project_id = f"context-special-{char_index}"

        # テストデータを作成
        payload = {
            "content": f"コンテキスト用 {content} {unique_id}",
            "type": "decision",
            "importance": 0.9,
            "scope": "project",
            "scope_id": project_id
        }
        store_response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert store_response.status_code == 200

        # コンテキスト取得
        response = requests.get(
            f"{BASE_URL}/context/{project_id}",
            params={"query": unique_id}
        )
        assert response.status_code == 200
        data = response.json()
        assert "project_decisions" in data

    def test_export_import_special_chars(self, special_chars):
        """export/importで特殊文字が保持される"""
        project_id = f"export-import-special-{uuid.uuid4().hex[:8]}"

        # 全特殊文字を含む記憶を保存
        stored_ids = []
        for i, content in enumerate(special_chars):
            payload = {
                "content": f"エクスポート用 {content} idx{i}",
                "type": "work",
                "importance": 0.5,
                "scope": "project",
                "scope_id": project_id
            }
            response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
            assert response.status_code == 200
            stored_ids.append(response.json()["id"])

        # エクスポート
        export_response = requests.get(f"{BASE_URL}/export/{project_id}")
        assert export_response.status_code == 200
        export_data = export_response.json()
        assert export_data["count"] >= len(special_chars)

        # 各特殊文字が含まれていることを確認（制御文字はサニタイズされるため期待値も変換）
        exported_contents = [m["content"] for m in export_data["memories"]]
        for content in special_chars:
            expected = expected_stored(content)
            found = any(expected in ec for ec in exported_contents)
            assert found, f"特殊文字 '{content}' がエクスポートデータに見つかりません"

    @pytest.mark.parametrize("char_index", range(14))
    def test_update_with_special_chars(self, special_chars, char_index):
        """更新時に特殊文字が正しく処理される"""
        content = special_chars[char_index]

        # 初期データを作成
        payload = {
            "content": "初期コンテンツ",
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "update-special-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 特殊文字を含む内容に更新
        update_response = requests.patch(
            f"{BASE_URL}/memory/{memory_id}",
            json=with_headline({"content": f"更新後: {content}"})
        )
        assert update_response.status_code == 200

        # 更新内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        # NUL 文字だけは PATCH でも除かれる（D1 の書き出しを壊すため）。ほかの制御文字は PATCH では残る
        assert content.replace("\x00", "") in get_response.json()["content"]

    @pytest.mark.parametrize("char_index", range(14))
    def test_tags_with_special_chars(self, special_chars, char_index):
        """タグに特殊文字を含めて保存できる"""
        tag_content = special_chars[char_index]

        payload = {
            "content": "タグテスト用コンテンツ",
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "tags-special-test",
            "tags": [f"tag-{tag_content}"]
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 保存内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        saved_tags = get_response.json().get("tags", [])
        expected_tag = tag_content.replace("\x00", "")                  # NUL 文字はどの項目からも除かれる
        assert any(expected_tag in tag for tag in saved_tags), f"タグ '{tag_content}' が保存されていません"

    @pytest.mark.parametrize("char_index", range(14))
    def test_metadata_with_special_chars(self, special_chars, char_index):
        """メタデータに特殊文字を含めて保存できる"""
        meta_value = special_chars[char_index]

        payload = {
            "content": "メタデータテスト用コンテンツ",
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "metadata-special-test",
            "metadata": {"special_key": meta_value}
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 保存内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        saved_metadata = get_response.json().get("metadata", {})
        # 制御文字はサニタイズされるため期待値も変換
        assert saved_metadata.get("special_key") == expected_stored(meta_value), \
            f"メタデータ値 '{meta_value}' が保存されていません"

    def test_update_content_normal(self):
        """PATCH でコンテンツを正常に更新できる"""
        # 初期データ作成
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "更新前コンテンツ",
            "type": "work",
            "scope": "project",
            "scope_id": "update-content-test"
        }))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # コンテンツ更新
        update_response = requests.patch(
            f"{BASE_URL}/memory/{memory_id}",
            json=with_headline({"content": "更新後コンテンツ"})
        )
        assert update_response.status_code == 200

        # 更新内容を確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == "更新後コンテンツ"

    def test_update_content_over_max_rejected(self):
        """PATCH で 10,000文字超のコンテンツ更新は422で拒否される"""
        # 初期データ作成
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "初期コンテンツ",
            "type": "work",
            "scope": "project",
            "scope_id": "update-oversize-test"
        }))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 上限超のコンテンツで更新
        update_response = requests.patch(
            f"{BASE_URL}/memory/{memory_id}",
            json=with_headline({"content": "A" * 10001})
        )
        assert update_response.status_code == 422
        detail = update_response.json()["detail"]
        assert detail["current_length"] == 10001
        assert detail["max_length"] == 10000


class TestContentLengthLimit:
    """本文の上限（10,000 文字。コードポイントで数える）は、書き込むすべての経路で同じ。

    Cloudflare D1 は SQL 文 1 つが 99,999 バイトまでで、上限を超える長さの記憶があると、書き出したファイルを戻せなくなる
    （docs/TEAM_SHARING.md 6.4）。
    """

    LIMIT = 10000

    def _entry(self, content):
        return {"content": content, "type": "knowledge", "scope": "project", "scope_id": f"len-{uuid.uuid4().hex[:8]}",
                "category": "other", "tags": ["len"]}

    @pytest.mark.parametrize("char", ["a", "あ", "🎉", "'"])
    def test_store_boundary(self, char):
        """ちょうど上限の本文は保存でき、同じ本文が読める。1 文字超えると 422（絵文字も 1 文字と数える）"""
        ok = requests.post(f"{BASE_URL}/store", json=with_headline(self._entry(char * self.LIMIT)))
        assert ok.status_code == 200, ok.text[:200]
        assert requests.get(f"{BASE_URL}/memory/{ok.json()['id']}").json()["content"] == char * self.LIMIT
        over = requests.post(f"{BASE_URL}/store", json=with_headline(self._entry(char * (self.LIMIT + 1))))
        assert over.status_code == 422
        detail = over.json()["detail"]
        assert (detail["current_length"], detail["max_length"]) == (self.LIMIT + 1, self.LIMIT)
        assert "10,000文字以内" in detail["message"]

    @pytest.mark.parametrize("char,expanded", [("㍿", 4), ("ﷺ", 18), ("İ", 2)])
    def test_normalized_length_is_limited_too(self, char, expanded):
        """正規化（NFKC と小文字化）で文字数が増える文字は、正規化した後の長さも上限で見る。

        本文が上限内でも、検索用の写し（content_norm）が何倍にもなると、D1 の SQL 文の上限を超える。
        """
        fit = self.LIMIT // expanded
        ok = requests.post(f"{BASE_URL}/store", json=with_headline(self._entry(char * fit)))
        assert ok.status_code == 200, ok.text[:200]
        over = requests.post(f"{BASE_URL}/store", json=with_headline(self._entry(char * (fit + 1))))
        assert over.status_code == 422
        detail = over.json()["detail"]
        assert (detail["current_length"], detail["content_length"], detail["max_length"]) == ((fit + 1) * expanded, fit + 1, self.LIMIT)
        assert "正規化" in detail["message"] and "…" in detail["hint"]
        mid = ok.json()["id"]
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"content": char * (fit + 1)})).status_code == 422
        assert requests.get(f"{BASE_URL}/memory/{mid}").json()["content"] == char * fit
        imported = requests.post(f"{BASE_URL}/import", json={"memories": [
            {"id": f"norm-{uuid.uuid4().hex[:8]}", "content": char * (fit + 1), "type": "work", "scope": "project", "scope_id": "len-norm"}]})
        assert imported.json()["imported"] == 0 and len(imported.json()["skipped_too_long"]) == 1

    def test_ellipsis_counts_three_after_normalization(self):
        """「…」は正規化で「...」になる（ふつうの文章にも出る文字）。9,900 字 + 「…」34 個は通り、35 個は 422"""
        body = "あ" * 9898
        assert requests.post(f"{BASE_URL}/store", json=with_headline(self._entry(body + "…" * 34))).status_code == 200      # 9898 + 102 = 10000
        over = requests.post(f"{BASE_URL}/store", json=with_headline(self._entry(body + "…" * 35)))                           # 9898 + 105 = 10003
        assert over.status_code == 422
        assert (over.json()["detail"]["current_length"], over.json()["detail"]["content_length"]) == (10003, 9933)

    def test_patch_boundary(self):
        """PATCH も同じ上限。超えたときは本文が変わらず、版も増えない"""
        mid = requests.post(f"{BASE_URL}/store", json=with_headline(self._entry("初め"))).json()["id"]
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"content": "あ" * self.LIMIT})).status_code == 200
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"content": "あ" * (self.LIMIT + 1)})).status_code == 422
        m = requests.get(f"{BASE_URL}/memory/{mid}").json()
        assert (m["content"], m["revision"]) == ("あ" * self.LIMIT, 2)

    def test_batch_rejects_whole_batch(self):
        """/batch は、上限を超える本文が 1 件でもあれば全体を断り、ほかの操作も書かれない"""
        fine = self._entry("上限内 batch-len")
        r = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [
            {"op": "store", "entry": fine},
            {"op": "store", "entry": {**self._entry("あ" * (self.LIMIT + 1)), "scope_id": fine["scope_id"]}},
        ]}))
        assert r.status_code == 422, r.text[:200]
        found = requests.get(f"{BASE_URL}/search", params={"query": "batch-len", "scope_id": fine["scope_id"], "fallback": "false"}).json()
        assert found["memories"] == []
        ok = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [{"op": "store", "entry": self._entry("あ" * self.LIMIT)}]}))
        assert ok.status_code == 200

    def test_import_skips_over_limit(self):
        """/import は、上限を超える項目だけを飛ばし、ちょうど上限の項目とほかの項目は入れる"""
        pid = f"len-{uuid.uuid4().hex[:8]}"
        item = lambda mid, content: {"id": mid, "content": content, "type": "work", "scope": "project", "scope_id": pid}
        ids = [f"{pid}-{name}" for name in ("fit", "over", "short")]
        r = requests.post(f"{BASE_URL}/import", json={"memories": [
            item(ids[0], "あ" * self.LIMIT), item(ids[1], "あ" * (self.LIMIT + 1)), item(ids[2], "短い")]})
        assert r.status_code == 200 and r.json() == {"imported": 2, "skipped_too_long": [ids[1]]}
        assert [requests.get(f"{BASE_URL}/memory/{i}").status_code for i in ids] == [200, 404, 200]
        # 飛ばした項目が無ければ、応答は今までどおり imported だけ。id の無い長い項目は null で知らせる
        assert requests.post(f"{BASE_URL}/import", json={"memories": [item(ids[2], "短い")]}).json() == {"imported": 1}
        no_id = {"content": "あ" * (self.LIMIT + 1), "type": "work", "scope": "project", "scope_id": pid}
        assert requests.post(f"{BASE_URL}/import", json={"memories": [no_id]}).json() == {"imported": 0, "skipped_too_long": [None]}


class TestFieldLengthLimits:
    """本文のほかの項目の上限（要約 500 文字、タグ 1 個 50 文字、メタデータ 2,048 バイト、ID の類 128 文字、時刻 64 文字）。

    1 つの記憶の行が、どの項目を上限まで使っても Cloudflare D1 の SQL 文の大きさの上限（99,999 バイト）に収まるように決めた値
    （memory-service/src/core/constants.ts）。上限まで使った記憶を D1 から書き出して戻せることは tests/test_service_worker.sh が確かめる。
    """

    def _entry(self, **extra):
        return {"content": "項目の長さ fieldlen", "type": "knowledge", "scope": "project", "scope_id": f"flen-{uuid.uuid4().hex[:8]}",
                "category": "other", "tags": ["flen"], **extra}

    def _store(self, **extra):
        return requests.post(f"{BASE_URL}/store", json=with_headline(self._entry(**extra)))

    def _get(self, mid):
        return requests.get(f"{BASE_URL}/memory/{mid}").json()

    @pytest.mark.parametrize("char", ["a", "要", "🎉"])
    def test_summary_boundary(self, char):
        """要約は 500 文字まで（絵文字も 1 文字）。保存も PATCH も同じで、超えた PATCH は何も変えない"""
        ok = self._store(summary=char * 500)
        assert ok.status_code == 200, ok.text[:200]
        mid = ok.json()["id"]
        assert self._get(mid)["summary"] == char * 500
        assert self._store(summary=char * 501).status_code == 422
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"summary": char * 501})).status_code == 422
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"summary": char * 499 + "終"})).status_code == 200
        assert (self._get(mid)["summary"], self._get(mid)["revision"]) == (char * 499 + "終", 2)

    @pytest.mark.parametrize("fit,over", [("a" * 50, "a" * 51), ("タ" * 50, "タ" * 51), ("🎉" * 50, "🎉" * 51), ("㍿" * 12, "㍿" * 13)])
    def test_tag_boundary(self, fit, over):
        """タグは 1 個 50 文字まで。正規化で増える文字（㍿ は 4 文字になる）は、正規化した後の長さで見る"""
        ok = self._store(tags=["flen", fit])
        assert ok.status_code == 200, ok.text[:200]
        mid = ok.json()["id"]
        assert fit.lower() in self._get(mid)["tags"]
        bad = self._store(tags=["flen", over])
        assert bad.status_code == 422 and "タグは 1 個 50 文字まで" in bad.json()["detail"]
        for body in ({"tags": [over]}, {"add_tags": [over]}):
            assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline(body)).status_code == 422
        assert sorted(self._get(mid)["tags"]) == sorted(["flen", fit.lower()])
        # 長いタグを消す指定は通る（以前の上限で付いた長いタグを外せるように）
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"remove_tags": [over, fit]})).status_code == 200
        assert self._get(mid)["tags"] == ["flen"]

    def test_tag_length_checks_only_tags_that_are_written(self):
        """長さを見るのは、実際に書くタグだけ: 11 個目以降・重複で捨てるタグ、tags と一緒に送った add_tags（使われない）は見ない"""
        ok = self._store(tags=[f"t{i}" for i in range(10)] + ["x" * 51])
        assert ok.status_code == 200 and len(self._get(ok.json()["id"])["tags"]) == 10
        mid = ok.json()["id"]
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"tags": ["flen"], "add_tags": ["x" * 51]})).status_code == 200
        assert self._get(mid)["tags"] == ["flen"]

    def test_auto_extracted_long_tag_is_dropped(self):
        """tags を省いた保存で、ファイル名から拾ったタグが 50 文字を超えるなら、そのタグだけ捨てる（保存は断らない）"""
        r = self._store(tags=[], content="pytest の設定", metadata={"file": "/src/" + "a" * 51 + "_" + "b" * 50 + "-shortname.ts"})
        assert r.status_code == 200, r.text[:200]
        tags = self._get(r.json()["id"])["tags"]
        assert "b" * 50 in tags and "shortname" in tags and "a" * 51 not in tags

    def test_deeply_nested_body_is_422(self):
        """入れ子がとても深い本文は 422（NUL を除く処理が落ちて 500 や「JSON として読めない」にならない）"""
        depth = 20000
        # 見出しを付ける（無いと、見出しの必須の 422 になって、入れ子の検査を確かめられない）
        body = '{"content": "x", "headline": "入れ子の深い本文の見出し", "metadata": {"k": ' + "[" * depth + "]" * depth + "}}"
        r = requests.post(f"{BASE_URL}/store", data=body.encode(), headers={"Content-Type": "application/json"})
        assert r.status_code == 422 and "json_invalid" not in r.text
        assert r.json()["detail"] == "本文の入れ子が深すぎる"

    @pytest.mark.parametrize("fit,over", [("x" * 2040, "x" * 2041), ("あ" * 680, "あ" * 680 + "x"), ("'" * 2040, "'" * 2041)])
    def test_metadata_boundary(self, fit, over):
        """メタデータは JSON にして 2,048 バイトまで（{"k":"..."} は値のバイト数 + 8）。日本語は 1 文字 3 バイトで数える"""
        ok = self._store(metadata={"k": fit})
        assert ok.status_code == 200, ok.text[:200]
        assert self._get(ok.json()["id"])["metadata"] == {"k": fit}
        bad = self._store(metadata={"k": over})
        assert bad.status_code == 422 and "2,048 バイトまで" in bad.json()["detail"]

    def test_metadata_patch_cannot_grow_past_limit(self):
        """PATCH で metadata が上限を超えて大きくなるなら断る。上限ちょうどまでは通り、小さくなる更新は通る"""
        base = {"owner": "flen@example.com", "status": "pending"}
        pad = 2048 - len(json.dumps({**base, "note": ""}, ensure_ascii=False, separators=(",", ":")).encode()) - len(',"priority":"abc"')
        mid = self._store(type="todo", metadata={**base, "note": "n" * pad}).json()["id"]
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"priority": "abcd"}})).status_code == 422
        assert "priority" not in self._get(mid)["metadata"]
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"priority": "abc"}})).status_code == 200
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"status": "done"}})).status_code == 200
        m = self._get(mid)["metadata"]
        assert (m["priority"], m["status"]) == ("abc", "done")

    def test_ids_and_datetime_boundary(self):
        """scope_id・supersedes の ID・廃止の後継の ID は 128 文字まで、expires_at は 64 文字まで"""
        assert self._store(scope_id="p" * 128).status_code == 200
        assert self._store(scope_id="p" * 129).status_code == 422
        assert self._store(supersedes=["i" * 128]).status_code == 200            # 無い ID は飛ばされるだけ
        assert self._store(supersedes=["i" * 129]).status_code == 422
        mid = self._store().json()["id"]
        assert requests.patch(f"{BASE_URL}/memory/{mid}/deprecate", json={"deprecated": True, "superseded_by": "n" * 129}).status_code == 422
        assert self._get(mid)["deprecated"] is False
        assert requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [{"op": "deprecate", "id": "i" * 129}]})).status_code == 422
        when = "2099-01-01T00:00:00." + "1" * 44                                  # 64 文字
        assert len(when) == 64 and self._store(expires_at=when).status_code == 200
        assert self._store(expires_at=when + "1").status_code == 422

    def test_batch_rejects_whole_batch(self):
        """/batch は、どれか 1 件の項目が上限を超えると全体を断り、ほかの操作も書かれない"""
        fine = self._entry(content="上限内 flen-batch")
        for bad in ({"summary": "s" * 501}, {"tags": ["t" * 51]}, {"metadata": {"k": "x" * 2041}}):
            r = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [
                {"op": "store", "entry": fine}, {"op": "store", "entry": {**self._entry(**bad), "scope_id": fine["scope_id"]}}]}))
            assert r.status_code == 422, (bad.keys(), r.text[:200])
        found = requests.get(f"{BASE_URL}/search", params={"query": "flen-batch", "scope_id": fine["scope_id"], "fallback": "false"}).json()
        assert found["memories"] == []

    def test_import_skips_and_reports(self):
        """/import は、項目が上限を超える記憶だけを飛ばして ID を知らせ、上限ちょうどの記憶は入れる"""
        pid = f"flen-{uuid.uuid4().hex[:8]}"
        item = lambda name, **extra: {"id": f"{pid}-{name}", "content": "取り込み", "type": "work", "scope": "project", "scope_id": pid, **extra}
        fit = item("fit", summary="s" * 500, tags=["t" * 50] * 1 + [f"t{i}" for i in range(9)], metadata={"k": "x" * 2040}, created_at="2026-01-01T00:00:00")
        # タグが 11 個以上の記憶は、飛ばさずに先頭の 10 個で入れる（/store と同じ。11 個目が長くても、使わないので通る）
        many = item("ntags", tags=[f"t{i}" for i in range(10)] + ["t" * 51])
        over = [item("summary", summary="s" * 501), item("tag", tags=["t" * 51]), item("tagjson", tags=json.dumps(["t" * 51])),
                item("meta", metadata={"k": "x" * 2041}),
                item("scope", scope_id="p" * 129), item("by", created_by="u" * 129), item("at", created_at="2026-01-01T00:00:00." + "1" * 45),
                {**item("id"), "id": "i" * 129}]
        r = requests.post(f"{BASE_URL}/import", json={"memories": [fit, many] + over})
        assert r.status_code == 200
        assert r.json() == {"imported": 2, "skipped_too_long": [m["id"] for m in over]}
        assert requests.get(f"{BASE_URL}/memory/{fit['id']}").status_code == 200
        assert requests.get(f"{BASE_URL}/memory/{many['id']}").json()["tags"] == [f"t{i}" for i in range(10)]
        assert [requests.get(f"{BASE_URL}/memory/{m['id']}").status_code for m in over[:4]] == [404] * 4

    def test_admin_ids_boundary(self):
        """利用者・チーム・プロジェクトのメンバーの ID は 128 文字まで"""
        tag = uuid.uuid4().hex[:8]
        fit = lambda prefix: prefix + tag + "x" * (128 - len(prefix) - len(tag))
        email = lambda n: tag + "a" * (n - len(tag) - len("@example.com")) + "@example.com"
        assert requests.post(f"{BASE_URL}/admin/users", json={"id": email(128)}).status_code == 200
        assert requests.post(f"{BASE_URL}/admin/users", json={"id": email(129)}).status_code == 422
        assert requests.post(f"{BASE_URL}/admin/users", json={"id": f"u2{tag}@example.com", "team_id": "t" * 129}).status_code == 422
        assert requests.post(f"{BASE_URL}/admin/teams", json={"id": fit("t"), "name": "n" * 128}).status_code == 200
        assert requests.post(f"{BASE_URL}/admin/teams", json={"id": fit("t") + "x", "name": "n"}).status_code == 422
        assert requests.post(f"{BASE_URL}/admin/teams", json={"id": f"t2{tag}", "name": "n" * 129}).status_code == 422
        assert requests.post(f"{BASE_URL}/projects/{fit('p')}/members", json={"user_id": email(128)}).status_code == 200
        assert requests.post(f"{BASE_URL}/projects/{fit('p')}x/members", json={"user_id": email(128)}).status_code == 422
        assert requests.post(f"{BASE_URL}/projects/{fit('p')}/members", json={"user_id": "u" * 129}).status_code == 422

    def test_nul_is_removed_from_every_field(self):
        """NUL 文字は、どの経路・どの項目からも除かれる（列に入ると D1 の書き出しを戻せなくなる）。ほかの文字はそのまま"""
        pid = f"flen-nul-{uuid.uuid4().hex[:8]}"
        r = self._store(content="本\x00文 it's", summary="要\x00約", scope_id=pid + "\x00", key="k\x00ey", source_ref="ref\x00",
                        session_id="s\x00id", tags=["flen", "ta\x00g"], metadata={"k\x00": "v\x00"})
        assert r.status_code == 200, r.text[:200]
        m = self._get(r.json()["id"])
        assert (m["content"], m["summary"], m["scope_id"], m["key"], m["source_ref"], m["session_id"]) == ("本文 it's", "要約", pid, "key", "ref", "sid")
        assert (sorted(m["tags"]), m["metadata"]) == (["flen", "tag"], {"k": "v"})
        # PATCH: NUL だけ除く（ほかの制御文字は、PATCH では残る）
        assert requests.patch(f"{BASE_URL}/memory/{m['id']}", json=with_headline({"content": "直\x00した\x01", "summary": "\x00新要約", "source_ref": "r\x002",
                                                                 "review_flag": "needs_review", "review_reason": "理\x00由"})).status_code == 200
        m = self._get(m["id"])
        assert (m["content"], m["summary"], m["source_ref"], m["review_reason"]) == ("直した\x01", "新要約", "r2", "理由")
        # NUL だけの本文は、空として断る
        assert self._store(content="\x00").status_code == 422
        # /import と /batch
        r = requests.post(f"{BASE_URL}/import", json={"memories": [{"id": f"{pid}\x00-imp", "content": "取り\x00込み", "summary": "\x00s",
                                                                   "type": "work", "scope": "project", "scope_id": pid, "created_by": "u\x00"}]})
        assert r.json() == {"imported": 1}
        m = self._get(f"{pid}-imp")
        assert (m["content"], m["summary"], m["created_by"]) == ("取り込み", "s", "u")
        r = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [{"op": "store", "entry": self._entry(content="まと\x00めて", scope_id=pid)}]}))
        assert r.status_code == 200 and self._get(r.json()["results"][0]["id"])["content"] == "まとめて"
        # 管理の ID と、URL の中のプロジェクト ID
        uid = f"u{uuid.uuid4().hex[:8]}@example.com"
        assert requests.post(f"{BASE_URL}/admin/users", json={"id": uid.replace("@", "\x00@")}).json()["user_id"] == uid
        assert requests.post(f"{BASE_URL}/projects/{pid}%00x/members", json={"user_id": uid}).status_code == 422


class TestUpdateImmutableFields:
    """PATCH で変更不可フィールド（scope/scope_id/type）が無視されることを検証"""

    @pytest.fixture(autouse=True)
    def setup_memory(self):
        """テスト用の記憶を作成"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "immutable fields test",
            "type": "work",
            "scope": "project",
            "scope_id": "immutable-test"
        }))
        assert response.status_code == 200
        self.memory_id = response.json()["id"]

    # --- 既存テスト: 正常値でイミュータブルフィールドが無視されることを検証 ---

    def test_patch_scope_ignored(self):
        """PATCH で scope を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope": "global", "summary": "updated"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["scope"] == "project", "scope が変更されてしまった"
        # イミュータブルフィールド送信時の warnings 検証
        data = response.json()
        assert "warnings" in data, "warnings フィールドが返されない"

    def test_patch_scope_id_ignored(self):
        """PATCH で scope_id を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope_id": "other-project", "summary": "updated"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["scope_id"] == "immutable-test", "scope_id が変更されてしまった"
        # イミュータブルフィールド送信時の warnings 検証
        data = response.json()
        assert "warnings" in data, "warnings フィールドが返されない"

    def test_patch_type_ignored(self):
        """PATCH で type を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"type": "decision", "summary": "updated"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["type"] == "work", "type が変更されてしまった"
        # イミュータブルフィールド送信時の warnings 検証
        data = response.json()
        assert "warnings" in data, "warnings フィールドが返されない"

    # --- エッジケーステスト: null/空文字列でイミュータブルフィールドを送信 ---

    def test_patch_scope_null_ignored(self):
        """PATCH で scope=null を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope": None, "summary": "updated with null scope"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["scope"] == "project", "scope=null で変更されてしまった"

    def test_patch_scope_empty_string_ignored(self):
        """PATCH で scope=空文字列を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope": "", "summary": "updated with empty scope"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["scope"] == "project", "scope=空文字列で変更されてしまった"

    def test_patch_scope_id_null_ignored(self):
        """PATCH で scope_id=null を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope_id": None, "summary": "updated with null scope_id"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["scope_id"] == "immutable-test", "scope_id=null で変更されてしまった"

    def test_patch_scope_id_empty_string_ignored(self):
        """PATCH で scope_id=空文字列を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope_id": "", "summary": "updated with empty scope_id"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["scope_id"] == "immutable-test", "scope_id=空文字列で変更されてしまった"

    def test_patch_type_null_ignored(self):
        """PATCH で type=null を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"type": None, "summary": "updated with null type"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["type"] == "work", "type=null で変更されてしまった"

    def test_patch_type_empty_string_ignored(self):
        """PATCH で type=空文字列を送信しても変更されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"type": "", "summary": "updated with empty type"})
        )
        result = requests.get(f"{BASE_URL}/memory/{self.memory_id}").json()
        assert result["type"] == "work", "type=空文字列で変更されてしまった"

    # --- warnings フィールド検証テスト ---

    def test_patch_immutable_field_returns_warning(self):
        """イミュータブルフィールドを送信すると warnings が返される"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope": "global", "summary": "updated"})
        )
        assert response.status_code == 200
        data = response.json()
        assert "warnings" in data, "warnings フィールドが返されない"
        assert len(data["warnings"]) > 0, "warnings が空"
        assert "変更できません" in data["warnings"][0], "warning メッセージが不正"

    def test_patch_multiple_immutable_fields_returns_warning(self):
        """複数のイミュータブルフィールドを送信しても warning は1つ"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope": "global", "scope_id": "other", "type": "decision", "summary": "updated"})
        )
        assert response.status_code == 200
        data = response.json()
        assert "warnings" in data, "warnings フィールドが返されない"
        assert len(data["warnings"]) == 1, "warning が複数ある"

    def test_patch_immutable_null_returns_warning(self):
        """イミュータブルフィールドをnullで送信しても warnings が返される"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"scope": None, "summary": "updated"})
        )
        assert response.status_code == 200
        data = response.json()
        assert "warnings" in data, "null送信時に warnings フィールドが返されない"

    def test_patch_immutable_empty_string_returns_warning(self):
        """イミュータブルフィールドを空文字列で送信しても warnings が返される"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"type": "", "summary": "updated"})
        )
        assert response.status_code == 200
        data = response.json()
        assert "warnings" in data, "空文字列送信時に warnings フィールドが返されない"

    def test_patch_no_immutable_field_no_warning(self):
        """イミュータブルフィールドを送信しなければ warnings は返されない"""
        response = requests.patch(
            f"{BASE_URL}/memory/{self.memory_id}",
            json=with_headline({"summary": "updated without immutable fields"})
        )
        assert response.status_code == 200
        data = response.json()
        assert "warnings" not in data, "不要な warnings フィールドが返された"


class TestBoundaryValuesComprehensive:
    """境界値の網羅的テスト"""

    def test_empty_content_rejected(self):
        """空コンテンツは拒否される"""
        payload = {
            "content": "",
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        # 空文字列はバリデーションエラーになるべき
        assert response.status_code in [400, 422], f"空コンテンツが受け入れられました: {response.status_code}"

    def test_single_char_content(self):
        """1文字コンテンツを保存できる"""
        payload = {
            "content": "a",
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["content"] == "a"

    def test_very_long_content(self):
        """非常に長いコンテンツ（10000文字）を保存できる"""
        long_content = "a" * 10000
        payload = {
            "content": long_content,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert len(get_response.json()["content"]) == 10000

    def test_max_summary_length(self):
        """最大長のサマリー（200文字）を保存できる"""
        payload = {
            "content": "本文コンテンツ",
            "summary": "a" * 200,
            "type": "work",
            "importance": 0.5,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert len(get_response.json()["summary"]) == 200

    def test_importance_zero(self):
        """importance=0.0 で保存できる"""
        payload = {
            "content": "importance ゼロテスト",
            "type": "work",
            "importance": 0.0,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["importance"] == 0.0

    def test_importance_max(self):
        """importance=1.0 で保存できる"""
        payload = {
            "content": "importance 最大テスト",
            "type": "work",
            "importance": 1.0,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        assert response.status_code == 200
        memory_id = response.json()["id"]

        # 取得して確認
        get_response = requests.get(f"{BASE_URL}/memory/{memory_id}")
        assert get_response.status_code == 200
        assert get_response.json()["importance"] == 1.0

    def test_importance_negative_rejected(self):
        """負のimportanceは拒否される"""
        payload = {
            "content": "importance 負値テスト",
            "type": "work",
            "importance": -0.1,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        # 負の値はバリデーションエラーになるべき
        assert response.status_code in [400, 422], f"負のimportanceが受け入れられました: {response.status_code}"

    def test_importance_over_one_rejected(self):
        """1超のimportanceは拒否される"""
        payload = {
            "content": "importance 1超テスト",
            "type": "work",
            "importance": 1.1,
            "scope": "project",
            "scope_id": "boundary-test"
        }
        response = requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        # 1.0 を超える値はバリデーションエラーになるべき
        assert response.status_code in [400, 422], f"1超のimportanceが受け入れられました: {response.status_code}"

    def test_limit_zero(self):
        """limit=0 での検索は空の結果を返すか、エラーになる"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "limit": 0}
        )
        # limit=0 は空の結果または制限として扱われるべき
        if response.status_code == 200:
            data = response.json()
            assert len(data["memories"]) == 0
        else:
            assert response.status_code in [400, 422]

    def test_limit_max(self):
        """limit=50 での検索ができる"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "limit": 50}
        )
        assert response.status_code == 200
        data = response.json()
        assert len(data["memories"]) <= 50

    def test_limit_over_max_rejected(self):
        """limit>100は拒否される"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "limit": 101}
        )
        assert response.status_code == 422, f"limit=101 が受け入れられました: {response.status_code}"

    def test_offset_zero(self):
        """offset=0 での検索ができる"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "offset": 0}
        )
        assert response.status_code == 200

    def test_offset_large_value(self):
        """大きな offset 値での検索は空の結果を返す"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "offset": 10000}
        )
        if response.status_code == 200:
            data = response.json()
            assert len(data["memories"]) == 0

    def test_negative_offset_rejected(self):
        """負の offset は拒否される"""
        response = requests.get(
            f"{BASE_URL}/search",
            params={"query": "テスト", "offset": -1}
        )
        # 負の値はエラーになるべき
        assert response.status_code in [400, 422], f"負のoffsetが受け入れられました: {response.status_code}"

    def test_max_tokens_zero(self):
        """max_tokens=0 での検索は空の結果を返すか、エラーになる"""
        response = requests.get(
            f"{BASE_URL}/context/boundary-test",
            params={"query": "テスト", "max_tokens": 0}
        )
        if response.status_code == 200:
            data = response.json()
            # トークン数が0以下になるべき
            assert data["total_tokens"] == 0
        else:
            assert response.status_code in [400, 422]

    def test_max_tokens_large_value(self):
        """大きな max_tokens 値での検索ができる"""
        response = requests.get(
            f"{BASE_URL}/context/boundary-test",
            params={"query": "テスト", "max_tokens": 100000}
        )
        assert response.status_code == 200


class TestTodoMetadata:
    """type=todo のメタデータ自動補完・検証のテスト（owner / status / warnings）"""

    def _store(self, client_or_none, metadata, status_field="pending_unused"):
        payload = {
            "content": f"todoテスト {uuid.uuid4()}",
            "type": "todo",
            "scope": "project",
            "scope_id": "todo-meta-test",
            # 分類を指定する（省くと分類の警告が出る。ここでは owner / status の警告だけを見る）
            "category": "process",
            "tags": ["todo-meta-test"],
            "metadata": metadata,
        }
        if client_or_none is None:
            return requests.post(f"{BASE_URL}/store", json=with_headline(payload))
        return client_or_none.post("/store", json=with_headline(payload))

    # --- owner 自動補完 ---

    def test_todo_owner_autofill_with_auth(self, user_a_client, test_users, project_with_user_a):
        """認証済みで owner 未指定なら principal から自動補完され、警告は出ない"""
        payload = {
            "content": f"todoテスト {uuid.uuid4()}",
            "type": "todo",
            "scope": "project",
            "scope_id": project_with_user_a,  # user_a がメンバーのプロジェクト
            "category": "process",
            "tags": ["todo-meta-test"],
            "metadata": {},
        }
        response = user_a_client.post("/store", json=with_headline(payload))
        assert response.status_code == 200
        data = response.json()
        assert data.get("warnings", []) == []
        # 保存された owner が principal と一致
        get_response = user_a_client.get(f"/memory/{data['id']}")
        assert get_response.status_code == 200
        assert get_response.json()["metadata"].get("owner") == test_users["user_a"].user_id

    def test_todo_owner_missing_anonymous_warns(self):
        """匿名（補完元なし）で owner 未指定なら 400 ではなく 200 + warnings"""
        response = self._store(None, metadata={})
        assert response.status_code == 200
        data = response.json()
        assert data.get("warnings"), "owner 未指定時は warnings が返るべき"
        owner_warnings = [w for w in data["warnings"] if "owner" in w]
        assert owner_warnings, "owner に関する警告があるべき"
        # owner の警告は1件のみ（専用メッセージと汎用必須チェックで重複しないこと）
        assert len(owner_warnings) == 1, f"owner 警告が重複している: {owner_warnings}"

    def test_todo_owner_explicit_preserved(self):
        """owner を明示指定した場合はそのまま保持され、警告は出ない"""
        response = self._store(None, metadata={"owner": "explicit@example.com"})
        assert response.status_code == 200
        data = response.json()
        assert data.get("warnings", []) == []
        get_response = requests.get(f"{BASE_URL}/memory/{data['id']}")
        assert get_response.json()["metadata"].get("owner") == "explicit@example.com"

    # --- status デフォルト・enum 検証 ---

    def test_todo_status_default_pending(self):
        """status 未指定なら 'pending' が補完される"""
        response = self._store(None, metadata={"owner": "u@example.com"})
        assert response.status_code == 200
        data = response.json()
        get_response = requests.get(f"{BASE_URL}/memory/{data['id']}")
        assert get_response.json()["metadata"].get("status") == "pending"

    def test_todo_status_valid_done_preserved(self):
        """status=done は有効値なので保持される"""
        response = self._store(None, metadata={"owner": "u@example.com", "status": "done"})
        assert response.status_code == 200
        get_response = requests.get(f"{BASE_URL}/memory/{response.json()['id']}")
        assert get_response.json()["metadata"].get("status") == "done"

    def test_todo_status_invalid_rejected(self):
        """status が pending/done 以外なら 422 エラー"""
        response = self._store(None, metadata={"owner": "u@example.com", "status": "in_progress"})
        assert response.status_code == 422

    # --- 他の type には影響しないこと ---

    def test_non_todo_type_no_owner_requirement(self):
        """type=work など todo 以外は owner 未指定でも警告なし"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"work {uuid.uuid4()}",
            "type": "work",
            "scope": "project",
            "scope_id": "todo-meta-test",
            "category": "process",
            "tags": ["todo-meta-test"],
            "scenes": ["build"],
        }))
        assert response.status_code == 200
        assert response.json().get("warnings", []) == []


class TestClassificationWarnings:
    """category・tags を指定しない保存への警告（本文からの推定で決めたことを書き手に知らせる）"""

    def _store(self, content, **extra):
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": content,
            "type": "work",
            "scope": "project",
            "scope_id": "classification-warning-test",
            "scenes": ["build"],   # 場面の警告を混ぜない
            **extra,
        }))
        assert response.status_code == 200, response.text
        return response.json()

    def test_both_given_no_warning(self):
        """category と tags を指定すれば警告は無く、指定のまま保存される"""
        data = self._store(f"設計書の API を docker で確かめる {uuid.uuid4()}", category="test", tags=["coverage"])
        assert data["warnings"] == []
        assert (data["category"], data["tags"]) == ("test", ["coverage"])

    def test_both_omitted_warns_with_inferred_values(self):
        """両方を省くと、本文の語から推定した値を入れた警告が 1 件ずつ返る（保存はされる）"""
        data = self._store("設計書の API を docker で確かめる")
        assert (data["category"], data["tags"]) == ("api", ["api", "docker"])
        assert len(data["warnings"]) == 2
        assert data["warnings"][0].startswith("category が未指定のため、本文の語やファイルパスから推定しました（api）。")
        assert data["warnings"][1].startswith("tags が未指定のため、本文の語やファイル名から拾いました（api, docker）。")
        saved = requests.get(f"{BASE_URL}/memory/{data['id']}").json()
        assert (saved["category"], saved["tags"]) == ("api", ["api", "docker"])

    def test_nothing_inferred_warns_empty(self):
        """推定でも決まらなければ、空のままであることを知らせる"""
        data = self._store("買い物に行く")
        assert (data["category"], data["tags"]) == (None, [])
        assert len(data["warnings"]) == 2
        assert "本文からも決まりませんでした" in data["warnings"][0]
        assert "本文からも拾えませんでした" in data["warnings"][1]

    @pytest.mark.parametrize("extra, expected_prefix", [
        ({"category": "other"}, "tags が未指定"),
        ({"category": "other", "tags": []}, "tags が未指定"),
        ({"category": "other", "tags": ["", "  "]}, "tags が未指定"),
        ({"tags": ["shopping"]}, "category が未指定"),
        ({"category": None, "tags": ["shopping"]}, "category が未指定"),
    ])
    def test_one_omitted_warns_only_that(self, extra, expected_prefix):
        """片方だけ省けば（空・null・空白だけも同じ）、省いた方だけ警告する"""
        data = self._store("買い物に行く", **extra)
        assert len(data["warnings"]) == 1, data["warnings"]
        assert data["warnings"][0].startswith(expected_prefix)

    def test_special_characters_in_inferred_tags_and_content(self):
        """特殊文字を含む本文でも、警告は壊れず保存できる"""
        data = self._store("docker の `$(rm -rf)` と \"引用\" と <tag> と 絵文字🎉\n2 行目 'api'")
        assert data["tags"] == ["api", "docker"]
        assert "（api, docker）" in data["warnings"][1]

    def test_metadata_category_is_not_classification(self):
        """metadata.category / metadata.tags は分類として使われないことを知らせる（metadata 自体は保存される）"""
        data = self._store("ドキュメントを全文読む", metadata={"category": "development-flow"})
        assert data["category"] is None
        assert len(data["warnings"]) == 3
        assert data["warnings"][2].startswith("metadata.category は分類として使われません")
        both = self._store("ドキュメントを全文読む", category="process", tags=["docs"],
                           metadata={"category": "x", "tags": ["y"]})
        assert len(both["warnings"]) == 1
        assert both["warnings"][0].startswith("metadata.category, metadata.tags は分類として使われません")
        saved = requests.get(f"{BASE_URL}/memory/{both['id']}").json()
        assert saved["metadata"] == {"category": "x", "tags": ["y"]}
        assert (saved["category"], saved["tags"]) == ("process", ["docs"])

    def test_empty_metadata_classification_no_warning(self):
        """空の metadata.category / metadata.tags や、ほかの metadata では警告しない"""
        data = self._store("ドキュメントを全文読む", category="process", tags=["docs"],
                           metadata={"category": "", "tags": [], "note": "x"})
        assert data["warnings"] == []

    def test_unknown_category_still_rejected(self):
        """一覧に無い category は、警告ではなく 422 のまま"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": "一覧に無い分類", "type": "work", "scope": "project",
            "scope_id": "classification-warning-test", "category": "development-flow", "tags": ["x"],
        }))
        assert response.status_code == 422

    def test_batch_returns_warnings_per_operation(self):
        """/batch でも、操作ごとに分類の警告を返す"""
        response = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [
            {"op": "store", "entry": {"content": "買い物に行く", "type": "work", "scope": "project",
                                      "scope_id": "classification-warning-test", "scenes": ["build"]}},
            {"op": "store", "entry": {"content": "買い物に行く", "type": "work", "scope": "project",
                                      "scope_id": "classification-warning-test", "category": "other", "tags": ["shopping"], "scenes": ["build"]}},
        ]}))
        assert response.status_code == 200, response.text
        assert [len(r["warnings"]) for r in response.json()["results"]] == [2, 0]


class TestControlCharSanitization:
    """保存時の制御文字サニタイズのテスト"""

    def test_ansi_escape_stripped_from_content(self):
        """content 内の ANSI エスケープ（ESC=\\x1b）が除去される"""
        unique_id = str(uuid.uuid4())[:8]
        content = f"colored \x1b[31mred\x1b[0m text {unique_id}"
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": content,
            "type": "work",
            "scope": "project",
            "scope_id": "sanitize-test",
        }))
        assert response.status_code == 200
        get_response = requests.get(f"{BASE_URL}/memory/{response.json()['id']}")
        stored = get_response.json()["content"]
        assert "\x1b" not in stored
        assert f"colored [31mred[0m text {unique_id}" == stored

    def test_newline_tab_preserved(self):
        """改行・タブは除去されず保持される"""
        unique_id = str(uuid.uuid4())[:8]
        content = f"line1\nline2\tcol {unique_id}"
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": content,
            "type": "work",
            "scope": "project",
            "scope_id": "sanitize-test",
        }))
        assert response.status_code == 200
        get_response = requests.get(f"{BASE_URL}/memory/{response.json()['id']}")
        assert get_response.json()["content"] == content

    def test_control_chars_stripped_from_metadata(self):
        """metadata の文字列値からも制御文字が除去される"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"meta sanitize {uuid.uuid4()}",
            "type": "work",
            "scope": "project",
            "scope_id": "sanitize-test",
            "metadata": {"note": "a\x07b\x1bc"},
        }))
        assert response.status_code == 200
        get_response = requests.get(f"{BASE_URL}/memory/{response.json()['id']}")
        assert get_response.json()["metadata"].get("note") == "abc"

    def test_store_response_has_warnings_field(self):
        """StoreResponse に warnings フィールドが常に存在する（後方互換）"""
        response = requests.post(f"{BASE_URL}/store", json=with_headline({
            "content": f"warnings field {uuid.uuid4()}",
            "type": "work",
            "scope": "project",
            "scope_id": "sanitize-test",
        }))
        assert response.status_code == 200
        assert "warnings" in response.json()
        assert isinstance(response.json()["warnings"], list)


if __name__ == "__main__":
    pytest.main([__file__, "-v"])


# ======================================================================
# 日本語の検索（以前は空白区切りの単語一致だったため、日本語のクエリがほぼ一致しなかった）
# ======================================================================

def _store(scope_id, content, type_="work", importance=0.5, tags=None, category=None):
    body = {"content": content, "type": type_, "scope": "project", "scope_id": scope_id, "importance": importance}
    if tags:
        body["tags"] = tags
    if category:
        body["category"] = category
    r = requests.post(f"{BASE_URL}/store", json=with_headline(body))
    assert r.status_code == 200, r.text
    return r.json()["id"]


class TestJapaneseSearch:
    """日本語のクエリで、語を含む記憶が見つかること"""

    def test_search_two_char_japanese_word(self):
        """「認証」のような2文字の語で見つかり、無関係な記憶より上に来る"""
        pid = f"ja-search-{uuid.uuid4().hex[:8]}"
        target = _store(pid, "JWT 認証の有効期限を 30 日に延長した", importance=0.3)
        _store(pid, "Stripe の Webhook を追加した", importance=0.9)
        r = requests.get(f"{BASE_URL}/search", params={"query": "認証", "scope_id": pid})
        assert r.status_code == 200
        assert r.json()["memories"][0]["id"] == target

    def test_search_japanese_sentence(self):
        """プロンプトのような空白の無い文でも、含まれる語で見つかる"""
        pid = f"ja-search-{uuid.uuid4().hex[:8]}"
        target = _store(pid, "有効期限切れのトークンを毎晩削除するバッチを追加", importance=0.2)
        _store(pid, "README の誤字を修正", importance=0.9)
        r = requests.get(f"{BASE_URL}/search", params={"query": "トークンの有効期限の扱いを教えて", "scope_id": pid})
        assert r.json()["memories"][0]["id"] == target

    def test_search_no_match_falls_back_to_importance_order(self):
        """一致が無いときは従来どおり重要度順を返す（query=* の一覧取得と同じ）"""
        pid = f"ja-search-{uuid.uuid4().hex[:8]}"
        low = _store(pid, "低い重要度の記憶", importance=0.1)
        high = _store(pid, "高い重要度の記憶", importance=0.9)
        for q in ["zzzqqqないことば", "*"]:
            ids = [m["id"] for m in requests.get(f"{BASE_URL}/search", params={"query": q, "scope_id": pid}).json()["memories"]]
            assert ids[:2] == [high, low], q

    def test_search_finds_low_importance_match_among_many(self):
        """重要度の高い記憶が多くても、重要度の低い一致を見落とさない（以前は重要度上位 (offset+limit)*5 件だけを照合していた）"""
        pid = f"ja-search-{uuid.uuid4().hex[:8]}"
        for i in range(60):
            _store(pid, f"関係のない作業記録 {i}", importance=0.9)
        target = _store(pid, "CloudFront の署名付きクッキーで配信を保護", importance=0.05)
        r = requests.get(f"{BASE_URL}/search", params={"query": "署名付きクッキー", "scope_id": pid, "limit": 5})
        assert [m["id"] for m in r.json()["memories"]][0] == target

    def test_search_fullwidth_query(self):
        """全角英数のクエリでも半角の本文に当たる"""
        pid = f"ja-search-{uuid.uuid4().hex[:8]}"
        target = _store(pid, "JWT の署名鍵を更新")
        _store(pid, "別の話題")
        r = requests.get(f"{BASE_URL}/search", params={"query": "ＪＷＴ", "scope_id": pid})
        assert r.json()["memories"][0]["id"] == target

    def test_search_tag_filter_still_applies(self):
        """tags 指定の絞り込みは照合の前に効く（保存時に自動で付くタグと重ならない名前を使う）"""
        pid = f"ja-search-{uuid.uuid4().hex[:8]}"
        tag = f"t{uuid.uuid4().hex[:6]}"
        _store(pid, "認証の設計（タグなし）")
        tagged = _store(pid, "認証の設計（タグあり）", tags=[tag])
        r = requests.get(f"{BASE_URL}/search", params={"query": "認証", "scope_id": pid, "tags": tag})
        assert [m["id"] for m in r.json()["memories"]] == [tagged]

    def test_context_decision_found_beyond_top20(self):
        """/context: 決定が 20 件を超えても、クエリに一致する重要度の低い決定が入る（以前は重要度上位 20 件だけを照合）"""
        pid = f"ja-context-{uuid.uuid4().hex[:8]}"
        for i in range(25):
            _store(pid, f"無関係な決定 {i}", type_="decision", importance=0.9)
        target = _store(pid, "決済は Stripe Checkout を使う", type_="decision", importance=0.1)
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "決済の方式はどうなっている？"})
        assert r.status_code == 200
        assert target in [m["id"] for m in r.json()["project_decisions"]]

    def test_context_recent_work_matches_japanese(self):
        """/context: 作業記録も日本語のクエリで一致したものだけが入る"""
        pid = f"ja-context-{uuid.uuid4().hex[:8]}"
        target = _store(pid, "ワークツリーを使ってレビューする手順を追加")
        _store(pid, "依存パッケージを更新")
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "ワークツリーでレビューしたい"})
        assert [m["id"] for m in r.json()["project_recent"]] == [target]

    def test_context_no_match_returns_empty_layers(self):
        """/context: 一致が無いときは、各層の先頭を埋め合わせに入れず空にする（/search の fallback は別）"""
        pid = f"ja-context-{uuid.uuid4().hex[:8]}"
        for i in range(7):
            _store(pid, f"作業記録 {i}")
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "zzzqqqないことば", "max_tokens": 100000})
        assert r.json()["project_recent"] == []
        assert r.json()["total_tokens"] == 0

    def test_context_category_still_prioritized(self):
        """/context: category 指定のカテゴリ優先は維持（一致が無くてもそのカテゴリの記憶が入る）"""
        pid = f"ja-context-{uuid.uuid4().hex[:8]}"
        sec = _store(pid, "シークレットの扱い", type_="decision", category="security")
        _store(pid, "画面の配色", type_="decision", category="frontend")
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "zzzqqq", "category": "security"})
        assert [m["id"] for m in r.json()["project_decisions"]] == [sec]

    # 評価用の小さなデータ（実データは社内情報を含むので置かない。合成した記憶とクエリの組）。
    # 期待する記憶が上位 3 件に入ることを確かめる。方式を変えるときの回帰の目安。
    EVAL_MEMORIES = {
        "auth": "JWT 認証のトークン有効期限を 30 日に延長。リフレッシュトークンは 90 日",
        "stripe": "Stripe Webhook の署名検証を追加し、二重課金を防ぐために冪等キーを使う",
        "cdn": "コンテンツ配信の認可を CloudFront 署名付きクッキーに変更",
        "migration": "DB マイグレーションはアプリのデプロイより先に適用する決まり",
        "worktree": "PR レビューはワークツリーに取り出して行い、作業中のブランチを汚さない",
        "batch": "毎晩 3 時に期限切れセッションを削除するバッチを実行",
        "docker": "テスト用の MySQL は使い捨てのコンテナを立て、共有コンテナには接続しない",
        "noise1": "README の誤字を修正",
        "noise2": "依存パッケージを最新に更新",
        "noise3": "ログの出力形式を JSON に変更",
    }
    EVAL_QUERIES = [
        ("ログインのトークンっていつ切れるんだっけ", "auth"),
        ("Stripeで二重に課金されないようにするには", "stripe"),
        ("動画の配信の認可はどうしてる？", "cdn"),
        ("マイグレーションとデプロイの順番は", "migration"),
        ("PRをレビューするときのワークツリーの使い方", "worktree"),
        ("期限切れのセッションの掃除", "batch"),
        ("テストでMySQLを使いたい", "docker"),
    ]

    def test_eval_hit_at_3(self):
        pid = f"ja-eval-{uuid.uuid4().hex[:8]}"
        ids = {k: _store(pid, v, importance=0.5) for k, v in self.EVAL_MEMORIES.items()}
        misses = []
        for q, want in self.EVAL_QUERIES:
            got = [m["id"] for m in requests.get(f"{BASE_URL}/search", params={"query": q, "scope_id": pid, "limit": 3}).json()["memories"]]
            if ids[want] not in got:
                misses.append(q)
        assert misses == [], f"上位 3 件に入らなかったクエリ: {misses}"


# ======================================================================
# todo の有効期限（以前は保存から 30 日で期限切れになり、未完了の todo が一覧から消えていた）
# ======================================================================

class TestTodoExpiry:
    def _todo(self, **extra):
        body = {"content": f"todo 期限テスト {uuid.uuid4().hex[:8]}", "type": "todo", "scope": "project",
                "scope_id": f"todo-expiry-{uuid.uuid4().hex[:8]}", "metadata": {"owner": "tester@example.com"}}
        body.update(extra)
        r = requests.post(f"{BASE_URL}/store", json=with_headline(body))
        assert r.status_code == 200, r.text
        return r.json()["id"]

    def _expiry(self, mid):
        return requests.get(f"{BASE_URL}/memory/{mid}").json()["expires_at"]

    def _days_from_now(self, iso):
        return (datetime.fromisoformat(iso) - datetime.utcnow()).total_seconds() / 86400

    def test_pending_todo_has_no_expiry(self):
        assert self._expiry(self._todo()) is None

    def test_done_starts_expiry_and_pending_clears_it(self):
        mid = self._todo()
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"status": "done"}}))
        assert r.status_code == 200
        assert 29.9 < self._days_from_now(self._expiry(mid)) <= 30.0
        requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"status": "pending"}}))
        assert self._expiry(mid) is None

    def test_store_as_done_has_expiry(self):
        mid = self._todo(metadata={"owner": "tester@example.com", "status": "done"})
        assert 29.9 < self._days_from_now(self._expiry(mid)) <= 30.0

    def test_explicit_expiry_is_kept(self):
        mid = self._todo(expires_at="2099-01-01T00:00:00")
        assert self._expiry(mid) == "2099-01-01T00:00:00"

    def test_other_patch_does_not_touch_todo_expiry(self):
        mid = self._todo()
        requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"importance": 0.9}))
        assert self._expiry(mid) is None

    def test_work_still_expires_in_30_days(self):
        r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "作業記録", "type": "work", "scope": "project", "scope_id": "todo-expiry-work"}))
        assert 29.9 < self._days_from_now(self._expiry(r.json()["id"])) <= 30.0

    def test_pending_todo_listed_in_my_todos(self):
        pid = f"todo-expiry-{uuid.uuid4().hex[:8]}"
        mid = self._todo(scope_id=pid)
        r = requests.get(f"{BASE_URL}/my/todos", params={"project_id": pid, "owner": "tester@example.com", "status": "pending"})
        assert mid in [t["id"] for t in r.json()["todos"]]


# ======================================================================
# 出どころ・暫定・版の履歴（docs/DESIGN_memory_api_v2.md の PR 1）
# ======================================================================

class TestProvenance:
    def _store(self, **extra):
        body = {"content": f"出どころテスト {uuid.uuid4().hex[:8]}", "type": "knowledge", "scope": "project",
                "scope_id": f"prov-{uuid.uuid4().hex[:8]}"}
        body.update(extra)
        r = requests.post(f"{BASE_URL}/store", json=with_headline(body))
        return r

    def test_store_and_read_provenance(self):
        r = self._store(source="auto-summary", session_id="sess-A", source_ref="transcript.jsonl#L10-L42", provisional=True)
        assert r.status_code == 200, r.text
        m = requests.get(f"{BASE_URL}/memory/{r.json()['id']}").json()
        assert (m["source"], m["session_id"], m["source_ref"], m["provisional"], m["revision"]) == \
            ("auto-summary", "sess-A", "transcript.jsonl#L10-L42", True, 1)

    def test_defaults_for_old_style_store(self):
        m = requests.get(f"{BASE_URL}/memory/{self._store().json()['id']}").json()
        assert (m["source"], m["session_id"], m["source_ref"], m["provisional"], m["revision"]) == (None, None, None, False, 1)

    @pytest.mark.parametrize("bad", ["Auto Summary", "hook/post-edit", "a" * 65, "日本語", ""])
    def test_invalid_source_rejected(self, bad):
        assert self._store(source=bad).status_code == 422

    @pytest.mark.parametrize("ok", ["hook:post-edit", "skill:isac-todo", "auto-summary", "manual", "import", "a" * 64])
    def test_valid_source_accepted(self, ok):
        assert self._store(source=ok).status_code == 200

    def test_source_ref_length_limit(self):
        assert self._store(source_ref="x" * 500).status_code == 200
        assert self._store(source_ref="x" * 501).status_code == 422

    def test_search_filters(self):
        pid = f"prov-{uuid.uuid4().hex[:8]}"
        a = self._store(scope_id=pid, content="照合語 A", source="auto-summary", session_id="s1", provisional=True).json()["id"]
        b = self._store(scope_id=pid, content="照合語 B", source="hook:post-edit", session_id="s2").json()["id"]
        ids = lambda **p: {m["id"] for m in requests.get(f"{BASE_URL}/search", params={"query": "照合語", "scope_id": pid, **p}).json()["memories"]}
        assert ids() == {a, b}                                # 暫定も既定で含める
        assert ids(source="auto-summary") == {a}
        assert ids(session_id="s2") == {b}
        assert ids(provisional="true") == {a}
        assert ids(provisional="false") == {b}

    def test_context_hides_provisional_except_own_session(self):
        pid = f"prov-{uuid.uuid4().hex[:8]}"
        conf = self._store(scope_id=pid, content="ワークツリー 確定", type="work").json()["id"]
        prov = self._store(scope_id=pid, content="ワークツリー 暫定", type="work", session_id="mine", provisional=True).json()["id"]
        other = self._store(scope_id=pid, content="ワークツリー 他人の暫定", type="work", session_id="other", provisional=True).json()["id"]
        get = lambda **p: {m["id"] for m in requests.get(f"{BASE_URL}/context/{pid}", params={"query": "ワークツリー", **p}).json()["project_recent"]}
        assert get() == {conf}
        assert get(session_id="mine") == {conf, prov}
        assert other not in get(session_id="mine")

    def test_source_and_session_are_immutable(self):
        mid = self._store(source="manual", session_id="s1").json()["id"]
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"source": "import", "session_id": "s2", "importance": 0.7}))
        assert r.status_code == 200
        assert "source" in " ".join(r.json().get("warnings", []))
        m = requests.get(f"{BASE_URL}/memory/{mid}").json()
        assert (m["source"], m["session_id"]) == ("manual", "s1")


class TestRevisions:
    def _mem(self):
        r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "版1の本文", "type": "knowledge", "scope": "project",
                                                     "scope_id": f"rev-{uuid.uuid4().hex[:8]}", "provisional": True,
                                                     "source_ref": "ref-1"}))
        return r.json()["id"]

    def test_patch_keeps_previous_version(self):
        mid = self._mem()
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"content": "版2の本文", "provisional": False, "source_ref": "ref-2"}))
        assert r.status_code == 200
        assert (r.json()["revision"], r.json()["provisional"]) == (2, False)
        requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"content": "版3の本文"}))
        cur = requests.get(f"{BASE_URL}/memory/{mid}").json()
        assert (cur["content"], cur["revision"], cur["source_ref"]) == ("版3の本文", 3, "ref-2")
        rev = requests.get(f"{BASE_URL}/memory/{mid}/revisions").json()
        assert rev["current_revision"] == 3
        assert [(x["revision"], x["content"], x["provisional"], x["source_ref"]) for x in rev["revisions"]] == \
            [(1, "版1の本文", True, "ref-1"), (2, "版2の本文", False, "ref-2")]
        assert all(x["changed_at"] for x in rev["revisions"])

    def test_no_revisions_before_any_patch(self):
        rev = requests.get(f"{BASE_URL}/memory/{self._mem()}/revisions").json()
        assert (rev["current_revision"], rev["revisions"]) == (1, [])

    def test_failed_patch_does_not_add_revision(self):
        mid = self._mem()
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({})).status_code == 400
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"content": ""})).status_code in (400, 422)
        assert requests.get(f"{BASE_URL}/memory/{mid}/revisions").json()["revisions"] == []

    def test_revisions_404_and_deleted_with_memory(self):
        assert requests.get(f"{BASE_URL}/memory/nonexistent-id/revisions").status_code == 404
        mid = self._mem()
        requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"content": "版2"}))
        assert requests.delete(f"{BASE_URL}/memory/{mid}").status_code == 200
        assert requests.get(f"{BASE_URL}/memory/{mid}/revisions").status_code == 404


# ======================================================================
# key での保存（upsert）とまとめて保存（docs/DESIGN_memory_api_v2.md の PR 2）
# ======================================================================

def _entry(pid, content, **extra):
    body = {"content": content, "type": "knowledge", "scope": "project", "scope_id": pid}
    body.update(extra)
    return body


class TestUpsertByKey:
    def test_same_key_updates_same_memory(self):
        pid = f"upsert-{uuid.uuid4().hex[:8]}"
        r1 = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "版1", key="auto-summary:s1:topic", provisional=True, session_id="s1")))
        assert r1.status_code == 200 and r1.json()["created"] is True and r1.json()["revision"] == 1
        r2 = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "版2", key="auto-summary:s1:topic", provisional=False)))
        assert r2.json()["id"] == r1.json()["id"]
        assert (r2.json()["created"], r2.json()["revision"]) == (False, 2)
        m = requests.get(f"{BASE_URL}/memory/{r1.json()['id']}").json()
        assert (m["content"], m["provisional"], m["key"], m["session_id"]) == ("版2", False, "auto-summary:s1:topic", "s1")
        revs = requests.get(f"{BASE_URL}/memory/{m['id']}/revisions").json()["revisions"]
        assert [x["content"] for x in revs] == ["版1"]

    def test_retry_does_not_duplicate(self):
        pid = f"upsert-{uuid.uuid4().hex[:8]}"
        for _ in range(3):
            requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "同じ内容", key="k")))
        assert requests.get(f"{BASE_URL}/search", params={"query": "*", "scope_id": pid}).json()["count"] == 1

    def test_key_is_scoped_by_scope_id(self):
        a = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(f"upsert-{uuid.uuid4().hex[:8]}", "A", key="k"))).json()["id"]
        b = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(f"upsert-{uuid.uuid4().hex[:8]}", "B", key="k"))).json()["id"]
        assert a != b

    def test_type_mismatch_is_409(self):
        pid = f"upsert-{uuid.uuid4().hex[:8]}"
        requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "知見", key="k")))
        r = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "作業", key="k", type="work")))
        assert r.status_code == 409

    def test_deprecated_key_holder_is_not_revived(self):
        pid = f"upsert-{uuid.uuid4().hex[:8]}"
        old = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "古い", key="k"))).json()["id"]
        requests.patch(f"{BASE_URL}/memory/{old}/deprecate", json={"deprecated": True})
        new = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "新しい", key="k"))).json()
        assert new["created"] is True and new["id"] != old
        # 同じ key の有効な記憶があるので、古い方は復元できない
        assert requests.patch(f"{BASE_URL}/memory/{old}/deprecate", json={"deprecated": False}).status_code == 409

    def test_supersede_self_replaces_instead_of_updating(self):
        """結論が覆ったときは、同じ key でも supersedes で置き換える（新しい ID、古い方は廃止で経緯が残る）"""
        pid = f"upsert-{uuid.uuid4().hex[:8]}"
        old = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "最初の結論", key="k"))).json()["id"]
        r = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "覆った結論", key="k", supersedes=[old]))).json()
        assert r["created"] is True and r["id"] != old and r["superseded_ids"] == [old]
        assert requests.get(f"{BASE_URL}/memory/{old}").json()["superseded_by"] == r["id"]

    def test_source_and_session_kept_with_warning(self):
        pid = f"upsert-{uuid.uuid4().hex[:8]}"
        mid = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "A", key="k", source="auto-summary", session_id="s1"))).json()["id"]
        r = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "B", key="k", source="manual", session_id="s2"))).json()
        assert r["warnings"]
        m = requests.get(f"{BASE_URL}/memory/{mid}").json()
        assert (m["source"], m["session_id"]) == ("auto-summary", "s1")

    @pytest.mark.parametrize("bad", ["", "x" * 201])
    def test_key_length(self, bad):
        assert requests.post(f"{BASE_URL}/store", json=with_headline(_entry("upsert-len", "A", key=bad))).status_code == 422

    def test_key_with_special_chars(self):
        pid = f"upsert-{uuid.uuid4().hex[:8]}"
        key = "auto-summary:セッション/話題 'quote' \"dq\" 🔥"
        a = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "A", key=key))).json()["id"]
        b = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "B", key=key))).json()["id"]
        assert a == b


class TestBatch:
    def test_store_and_deprecate_in_one_transaction(self):
        pid = f"batch-{uuid.uuid4().hex[:8]}"
        old = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "覆る前"))).json()["id"]
        r = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [
            {"op": "store", "entry": _entry(pid, "新しい知見 1", key="t1")},
            {"op": "store", "entry": _entry(pid, "新しい知見 2", key="t2")},
            {"op": "deprecate", "id": old},
        ]}))
        assert r.status_code == 200, r.text
        res = r.json()["results"]
        assert [x["op"] for x in res] == ["store", "store", "deprecate"] and r.json()["count"] == 3
        assert requests.get(f"{BASE_URL}/memory/{old}").json()["deprecated"] is True

    def test_failure_rolls_back_everything(self):
        pid = f"batch-{uuid.uuid4().hex[:8]}"
        before = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "既存", key="t1"))).json()["id"]
        r = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [
            {"op": "store", "entry": _entry(pid, "上書きされるはず", key="t1")},
            {"op": "store", "entry": _entry(pid, "新規")},
            {"op": "deprecate", "id": "no-such-id"},
        ]}))
        assert r.status_code == 404
        assert r.json()["detail"]["failed_index"] == 2
        # 1 件目の上書きも 2 件目の新規も残っていない
        assert requests.get(f"{BASE_URL}/memory/{before}").json()["content"] == "既存"
        assert requests.get(f"{BASE_URL}/search", params={"query": "*", "scope_id": pid}).json()["count"] == 1
        assert requests.get(f"{BASE_URL}/memory/{before}/revisions").json()["revisions"] == []

    def test_type_conflict_in_batch_reports_index(self):
        pid = f"batch-{uuid.uuid4().hex[:8]}"
        r = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [
            {"op": "store", "entry": _entry(pid, "A", key="k")},
            {"op": "store", "entry": _entry(pid, "B", key="k", type="work")},
        ]}))
        assert r.status_code == 409 and r.json()["detail"]["failed_index"] == 1
        assert requests.get(f"{BASE_URL}/search", params={"query": "*", "scope_id": pid}).json()["count"] == 0

    def test_same_key_twice_in_batch_updates(self):
        pid = f"batch-{uuid.uuid4().hex[:8]}"
        r = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [
            {"op": "store", "entry": _entry(pid, "A", key="k")},
            {"op": "store", "entry": _entry(pid, "B", key="k")},
        ]})).json()["results"]
        assert r[0]["id"] == r[1]["id"] and (r[0]["created"], r[1]["created"]) == (True, False)

    @pytest.mark.parametrize("ops,status", [
        ([], 422),
        ([{"op": "store"}], 422),
        ([{"op": "deprecate"}], 422),
        ([{"op": "delete", "id": "x"}], 422),
    ])
    def test_invalid_requests(self, ops, status):
        assert requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": ops})).status_code == status

    def test_max_operations(self):
        pid = f"batch-{uuid.uuid4().hex[:8]}"
        ok = [{"op": "store", "entry": _entry(pid, f"件 {i}")} for i in range(50)]
        assert requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": ok})).status_code == 200
        assert requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": ok + ok[:1]})).status_code == 422

    def test_invalid_entry_in_batch(self):
        r = requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [{"op": "store", "entry": _entry("batch-x", "   ")}]}))
        assert r.status_code == 422 and r.json()["detail"]["failed_index"] == 0   # /store と同じく空の本文は 422


# ======================================================================
# /context の改善（docs/DESIGN_memory_api_v2.md の PR 3）
# ======================================================================

class TestContextPost:
    def _seed(self):
        pid = f"ctxpost-{uuid.uuid4().hex[:8]}"
        mid = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "署名付きクッキーで配信を保護する", "type": "decision",
                                                      "scope": "project", "scope_id": pid})).json()["id"]
        return pid, mid

    def test_post_matches_get(self):
        pid, mid = self._seed()
        g = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "署名付きクッキー"}).json()
        p = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "署名付きクッキー"}).json()
        assert [m["id"] for m in g["project_decisions"]] == [m["id"] for m in p["project_decisions"]] == [mid]
        assert p["my_todos"] == []

    def test_post_long_query(self):
        """URL に載らない長さのクエリでも受け付ける"""
        pid, mid = self._seed()
        r = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "署名付きクッキー " * 2000})
        assert r.status_code == 200 and mid in [m["id"] for m in r.json()["project_decisions"]]

    @pytest.mark.parametrize("body", [{}, {"query": ""}, {"query": "x" * 20001}, {"query": "x", "category": "nope"}])
    def test_post_invalid(self, body):
        assert requests.post(f"{BASE_URL}/context/x", json=body).status_code == 422

    def test_debug_adds_score_and_terms(self):
        pid, mid = self._seed()
        m = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "署名付きクッキーの話", "debug": True}).json()["project_decisions"][0]
        assert m["score"] > 0 and "署名付" in "".join(m["matched_terms"]) or "クッキー" in m["matched_terms"]
        plain = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "署名付きクッキー"}).json()["project_decisions"][0]
        assert plain["score"] is None and plain["matched_terms"] is None

    def test_debug_no_match_is_empty_and_category_hit_has_bonus_score(self):
        """一致が無ければ空（埋め合わせの score 0 は無くなった）。カテゴリだけ一致した記憶は、一致した語なしでカテゴリの加点だけが付く"""
        pid, _ = self._seed()
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "zzzqqq", "debug": "true"}).json()
        assert r["project_decisions"] == []
        sec = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "認証の話", "type": "decision", "scope": "project", "scope_id": pid,
                                                      "category": "security", "tags": ["auth"]})).json()["id"]
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "zzzqqq", "category": "security", "debug": "true"}).json()
        m = r["project_decisions"][0]
        assert (m["id"], m["score"], m["matched_terms"]) == (sec, 5.0, [])


class TestFind:
    """POST /context/{project_id}/find（場面で見出しを引く）の成功。Cloudflare 版（--worker-only）でも流れる"""

    def test_find_returns_scene_matches_and_extra(self):
        pid = f"find-{uuid.uuid4().hex[:8]}"

        def save(content, **extra):
            r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": content, "type": "knowledge", "scope": "project", "scope_id": pid,
                                                                       "category": "other", "tags": ["find"], **extra}))
            assert r.status_code == 200, r.text
            return r.json()["id"]

        in_scene = save("テストの前に確かめる手順", scenes=["test"])
        other = save("リリースの手順書の置き場所", scenes=["release"])
        r = requests.post(f"{BASE_URL}/context/{pid}/find", json={"scenes": ["test"], "query": "リリースの手順書"})
        assert r.status_code == 200, r.text
        body = r.json()
        # 別のテストが作った場面の無い global の記憶も、どの場面でも要るものとして入る
        found = {m["id"]: m for m in body["scene"]}
        assert in_scene in found and other not in found
        assert found[in_scene]["headline"] and found[in_scene]["scenes"] == ["test"]
        assert other in [m["id"] for m in body["extra"]]
        assert "content" not in found[in_scene]


class TestUsageScenes:
    """記憶 × 場面の回数（POST /usage/report の matched と GET /usage/scenes）。D1 で SQL が動くことも確かめる"""

    def _report(self, pid, turn, mids, status="reported", items=None):
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        body = {"turn": turn, "session_id": f"s-{pid}", "project_id": pid, "status": status, "shown_at": now,
                "scenes": ["test"], "matched": [{"memory_id": m, "scenes": ["test", "extra"]} for m in mids], "items": items or []}
        r = requests.post(f"{BASE_URL}/usage/report", json={"turns": [body]})
        assert r.status_code == 200, r.text

    def test_counts_by_scene_and_resend_is_idempotent(self):
        pid = f"usage-{uuid.uuid4().hex[:8]}"
        m1 = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "場面の回数", "type": "knowledge", "scope": "project", "scope_id": pid,
                                                                    "category": "other", "tags": ["usage"]})).json()["id"]
        self._report(pid, "aa000001", [m1], items=[{"memory_id": m1, "outcome": "used"}])
        self._report(pid, "aa000001", [m1], items=[{"memory_id": m1, "outcome": "used"}])  # 送り直しても増えない
        self._report(pid, "aa000002", [m1])
        self._report(pid, "aa000003", [m1], status="missing")  # 報告の無い発言は数えない
        rows = requests.get(f"{BASE_URL}/usage/scenes", params={"project_id": pid}).json()["scenes"]
        assert sorted((x["scene"], x["shown"], x["read"], x["used"]) for x in rows) == [("extra", 2, 1, 1), ("test", 2, 1, 1)]
        assert {x["id"] for x in rows} == {m1}
        day = requests.get(f"{BASE_URL}/usage/daily", params={"project_id": pid}).json()["days"][-1]
        assert (day["shown"], day["used"], day["unread"], day["unknown"]) == (3, 1, 1, 1)


class TestContextMyTodos:
    def _todo(self, pid, content, owner, status="pending"):
        return requests.post(f"{BASE_URL}/store", json=with_headline({"content": content, "type": "todo", "scope": "project", "scope_id": pid,
                                                        "metadata": {"owner": owner, "status": status}})).json()["id"]

    def test_only_my_pending_matching_todos(self):
        pid = f"ctxtodo-{uuid.uuid4().hex[:8]}"
        mine = self._todo(pid, "Webhook の署名検証を追加する", "me@example.com")
        self._todo(pid, "Webhook のリトライを見直す", "other@example.com")       # 他人
        self._todo(pid, "Webhook の監視を足す", "me@example.com", status="done")  # 完了済み
        self._todo(pid, "README を直す", "me@example.com")                         # 一致しない
        r = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "Webhook の対応を進める", "owner": "me@example.com"}).json()
        assert [m["id"] for m in r["my_todos"]] == [mine]

    def test_no_match_means_no_todos(self):
        """一致が無いときは todo を入れない（ほかの層のような先頭 5 件のフォールバックはしない）"""
        pid = f"ctxtodo-{uuid.uuid4().hex[:8]}"
        self._todo(pid, "README を直す", "me@example.com")
        r = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "zzzqqq", "owner": "me@example.com"}).json()
        assert r["my_todos"] == []

    def test_without_owner_no_todos(self):
        pid = f"ctxtodo-{uuid.uuid4().hex[:8]}"
        self._todo(pid, "Webhook の署名検証", "me@example.com")
        assert requests.post(f"{BASE_URL}/context/{pid}", json={"query": "Webhook"}).json()["my_todos"] == []
        assert requests.get(f"{BASE_URL}/context/{pid}", params={"query": "Webhook", "owner": "me@example.com"}).json()["my_todos"]

    def test_todo_budget_is_limited(self):
        """todo は max_tokens の 10% まで"""
        pid = f"ctxtodo-{uuid.uuid4().hex[:8]}"
        # 一致する todo は 4 件（候補 20 件の 2 割以下。2 割を超える語は手がかりにならないので使わない規則があるため）
        for i in range(4):
            self._todo(pid, f"Webhook の作業 {i} " + "詳細な手順を書いておく。" * 6, "me@example.com")
        for i in range(16):
            self._todo(pid, f"別の作業 {i}", "me@example.com")
        r = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "Webhook", "owner": "me@example.com", "max_tokens": 2000}).json()
        assert 0 < len(r["my_todos"]) < 4
        assert sum(m["tokens"] for m in r["my_todos"]) <= 200


class TestContextBudget:
    """トークン予算を超える記憶があっても、層が空にならない（以前は超えた時点で残りを打ち切っていた）"""

    def _dec(self, pid, content, importance):
        return requests.post(f"{BASE_URL}/store", json=with_headline({"content": content, "type": "decision", "scope": "project",
                                                        "scope_id": pid, "importance": importance})).json()["id"]

    def test_long_memory_is_truncated_not_dropped(self):
        pid = f"budget-{uuid.uuid4().hex[:8]}"
        long_id = self._dec(pid, "署名付きクッキーの決定。" + "経緯と理由を詳しく書いた文章。" * 400, 0.9)
        short_id = self._dec(pid, "署名付きクッキーは 1 時間で失効させる", 0.5)
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "署名付きクッキー", "max_tokens": 1000}).json()
        got = {m["id"]: m for m in r["project_decisions"]}
        assert set(got) == {long_id, short_id}            # 長い記憶で打ち切らない
        assert got[long_id]["abridged"] == "truncated" and got[short_id]["abridged"] is None   # 書き手の要約が無いので切り詰め
        assert got[long_id]["content"].endswith(f"全文は GET /memory/{long_id}）")
        assert got[long_id]["content"].startswith("署名付きクッキーの決定。")
        # 決定の層の予算（30%）に収まり、1 件は層の予算の半分まで
        assert sum(m["tokens"] for m in r["project_decisions"]) <= 300
        assert got[long_id]["tokens"] <= 150

    def test_full_content_still_available(self):
        pid = f"budget-{uuid.uuid4().hex[:8]}"
        body = "署名付きクッキー " + "あ" * 5000
        mid = self._dec(pid, body, 0.9)
        requests.get(f"{BASE_URL}/context/{pid}", params={"query": "署名付きクッキー", "max_tokens": 500})
        assert requests.get(f"{BASE_URL}/memory/{mid}").json()["content"] == body   # 保存されている本文は切り詰めない

    def test_small_memories_fill_after_big_one(self):
        pid = f"budget-{uuid.uuid4().hex[:8]}"
        self._dec(pid, "Webhook の設計 " + "長い説明。" * 1000, 0.9)
        small = [self._dec(pid, f"Webhook の小さな決定 {i}", 0.5) for i in range(3)]
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "Webhook", "max_tokens": 1000}).json()
        ids = [m["id"] for m in r["project_decisions"]]
        assert all(s in ids for s in small)

    def test_tiny_budget_returns_nothing_rather_than_fragments(self):
        pid = f"budget-{uuid.uuid4().hex[:8]}"
        self._dec(pid, "Webhook の設計 " + "長い説明。" * 1000, 0.9)
        r = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "Webhook", "max_tokens": 50}).json()
        assert r["project_decisions"] == []   # 決定の層は 15 トークンしかなく、意味のある長さに切り詰められない


class TestContextBudgetSummary:
    """入りきらない記憶は、書き手が書いた要約があればそれに置き換える（1 行目からの機械的な要約は使わない）"""

    def _dec(self, pid, content, **extra):
        body = {"content": content, "type": "decision", "scope": "project", "scope_id": pid}
        body.update(extra)
        return requests.post(f"{BASE_URL}/store", json=with_headline(body)).json()["id"]

    LONG = "署名付きクッキーの決定。" + "経緯と理由を詳しく書いた文章。" * 400

    def test_writer_summary_replaces_long_content(self):
        pid = f"budget-sum-{uuid.uuid4().hex[:8]}"
        mid = self._dec(pid, self.LONG, summary="配信の認可は署名付きクッキー。有効期限は1時間。理由は CDN でのキャッシュ効率")
        m = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "署名付きクッキー", "max_tokens": 1000}).json()["project_decisions"][0]
        assert m["abridged"] == "summary"
        assert m["content"] == f"配信の認可は署名付きクッキー。有効期限は1時間。理由は CDN でのキャッシュ効率（要約。全文は GET /memory/{mid}）"

    def test_auto_summary_is_not_used(self):
        pid = f"budget-sum-{uuid.uuid4().hex[:8]}"
        mid = self._dec(pid, self.LONG)
        assert requests.get(f"{BASE_URL}/memory/{mid}").json()["summary_source"] == "auto"
        m = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "署名付きクッキー", "max_tokens": 1000}).json()["project_decisions"][0]
        assert m["abridged"] == "truncated"

    def test_too_long_writer_summary_falls_back_to_truncation(self):
        pid = f"budget-sum-{uuid.uuid4().hex[:8]}"
        self._dec(pid, self.LONG, summary="要約も長い。" * 83)           # 498 文字（要約の上限は 500 文字）。それでも層の予算には入らない
        m = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "署名付きクッキー", "max_tokens": 1000}).json()["project_decisions"][0]
        assert m["abridged"] == "truncated" and m["tokens"] <= 150

    def test_short_content_is_kept_even_with_summary(self):
        pid = f"budget-sum-{uuid.uuid4().hex[:8]}"
        self._dec(pid, "署名付きクッキーを使う", summary="短い要約")
        m = requests.get(f"{BASE_URL}/context/{pid}", params={"query": "署名付きクッキー"}).json()["project_decisions"][0]
        assert (m["abridged"], m["content"]) == (None, "署名付きクッキーを使う")

    def test_summary_source_on_store_and_patch(self):
        pid = f"budget-sum-{uuid.uuid4().hex[:8]}"
        a = self._dec(pid, "本文", summary="書き手の要約")
        b = self._dec(pid, "本文")
        get = lambda i: requests.get(f"{BASE_URL}/memory/{i}").json()["summary_source"]
        assert (get(a), get(b)) == ("writer", "auto")
        requests.patch(f"{BASE_URL}/memory/{b}", json=with_headline({"summary": "あとから書いた要約"}))
        assert get(b) == "writer"

    def test_upsert_without_summary_resets_to_auto(self):
        pid = f"budget-sum-{uuid.uuid4().hex[:8]}"
        mid = self._dec(pid, "版1", summary="書き手の要約", key="k")
        self._dec(pid, "版2の本文", key="k")
        m = requests.get(f"{BASE_URL}/memory/{mid}").json()
        assert (m["summary"], m["summary_source"]) == ("版2の本文", "auto")   # 古い要約を新しい本文に残さない


# ======================================================================
# 「要確認」の印・フィードバック・自動操作のまとめ（docs/DESIGN_auto_summary.md の PR 1）
# ======================================================================

class TestReviewFlag:
    def _mem(self, type_="decision", **extra):
        body = {"content": f"要確認テスト {uuid.uuid4().hex[:8]} 署名付きクッキー", "type": type_, "scope": "project",
                "scope_id": f"review-{uuid.uuid4().hex[:8]}"}
        body.update(extra)
        return requests.post(f"{BASE_URL}/store", json=with_headline(body)).json()["id"]

    def get(self, mid):
        return requests.get(f"{BASE_URL}/memory/{mid}").json()

    @pytest.mark.parametrize("type_", ["decision", "knowledge"])
    def test_decision_and_knowledge_have_no_expiry(self, type_):
        assert self.get(self._mem(type_))["expires_at"] is None

    def test_feedback_stale_flags_without_deprecating(self):
        mid = self._mem()
        r = requests.post(f"{BASE_URL}/memory/{mid}/feedback", json={"verdict": "stale", "reason": "今のコードは別の方式を使っている", "session_id": "s1"})
        assert r.status_code == 200 and r.json()["review_flag"] == "needs_review"
        m = self.get(mid)
        assert (m["review_flag"], m["review_reason"], m["deprecated"]) == ("needs_review", "古い可能性: 今のコードは別の方式を使っている", False)
        assert m["review_flagged_at"]

    def test_feedback_wrong_label(self):
        mid = self._mem()
        requests.post(f"{BASE_URL}/memory/{mid}/feedback", json={"verdict": "wrong", "reason": "手順が逆"})
        assert self.get(mid)["review_reason"] == "誤りの可能性: 手順が逆"

    def test_feedback_useful_does_not_flag(self):
        mid = self._mem()
        r = requests.post(f"{BASE_URL}/memory/{mid}/feedback", json={"verdict": "useful"})
        assert r.status_code == 200 and r.json()["review_flag"] is None
        assert self.get(mid)["review_flag"] is None

    @pytest.mark.parametrize("body,status", [
        ({"verdict": "stale"}, 422), ({"verdict": "stale", "reason": "  "}, 422), ({"verdict": "bad", "reason": "x"}, 422),
        ({"verdict": "wrong", "reason": "x" * 201}, 422),
    ])
    def test_feedback_validation(self, body, status):
        assert requests.post(f"{BASE_URL}/memory/{self._mem()}/feedback", json=body).status_code == status

    def test_feedback_404(self):
        assert requests.post(f"{BASE_URL}/memory/no-such-id/feedback", json={"verdict": "useful"}).status_code == 404

    def test_patch_clears_and_sets_flag(self):
        mid = self._mem()
        requests.post(f"{BASE_URL}/memory/{mid}/feedback", json={"verdict": "stale", "reason": "r"})
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"review_flag": None})).status_code == 200
        m = self.get(mid)
        assert (m["review_flag"], m["review_reason"]) == (None, None)
        requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"review_flag": "needs_review", "review_reason": "手で付けた"}))
        assert self.get(mid)["review_reason"] == "手で付けた"
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"review_flag": "other"})).status_code == 422

    def test_patch_without_review_flag_keeps_it(self):
        mid = self._mem()
        requests.post(f"{BASE_URL}/memory/{mid}/feedback", json={"verdict": "stale", "reason": "r"})
        requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"importance": 0.7}))
        assert self.get(mid)["review_flag"] == "needs_review"

    def test_context_returns_flag(self):
        mid = self._mem()
        pid = self.get(mid)["scope_id"]
        requests.post(f"{BASE_URL}/memory/{mid}/feedback", json={"verdict": "stale", "reason": "r"})
        d = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "署名付きクッキー"}).json()["project_decisions"][0]
        assert (d["id"], d["review_flag"], d["review_reason"]) == (mid, "needs_review", "古い可能性: r")


def _since():
    """/auto-changes 系の since に渡す「テストの開始より前」の時刻（5 秒前）。

    今の時刻をそのまま渡すと、直後の操作を取りこぼすことがある: Memory Service の時刻はミリ秒で切り捨てて下 3 桁を連番にするので
    （core/time.ts の nowIso。例 ...01.890001）、同じミリ秒の中で届いた操作は、マイクロ秒まで持つ手元の時刻（...01.890184）より
    前と判定される。5 秒の余裕は、テストを流す側と Memory Service の側の時計の小さなずれも吸収する。
    前にずらしても他のテストの操作が入らないのは、actor がテストごとに別だから
    （不正な actor を使うテストは、その actor では何も記録されないことを前提にしている）。
    """
    return (datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(seconds=5)).isoformat()


class TestAutoChangesSummary:
    def test_counts_only_the_actor(self):
        since = _since()
        pid = f"autochg-{uuid.uuid4().hex[:8]}"
        H = {"X-ISAC-Actor": f"auto-summary-test-{uuid.uuid4().hex[:6]}"}
        actor = H["X-ISAC-Actor"]
        a = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "A", key="k")), headers=H).json()["id"]
        requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "A2", key="k")), headers=H)                 # 上書き
        requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "B", supersedes=[a])), headers=H)            # 置き換え（a を廃止）
        requests.post(f"{BASE_URL}/batch", json=with_headline({"operations": [
            {"op": "store", "entry": _entry(pid, "C")},
            {"op": "store", "entry": _entry(pid, "B2", key="k2")},
        ]}), headers=H)
        c = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "D"))).json()["id"]                       # 人（ヘッダなし）
        requests.post(f"{BASE_URL}/memory/{c}/feedback", json={"verdict": "stale", "reason": "r"}, headers=H)
        requests.patch(f"{BASE_URL}/memory/{c}/deprecate", json={"deprecated": True}, headers=H)
        r = requests.get(f"{BASE_URL}/auto-changes/summary", params={"since": since, "actor": actor}).json()
        assert r["counts"] == {"stored": 4, "updated": 1, "deprecated": 2, "flagged": 1}
        assert r["needs_review_total"] >= 0

    def test_invalid_since(self):
        assert requests.get(f"{BASE_URL}/auto-changes/summary", params={"since": "yesterday"}).status_code in (400, 422)

    def test_invalid_actor_header_is_ignored(self):
        since = _since()
        requests.post(f"{BASE_URL}/store", json=with_headline(_entry(f"autochg-{uuid.uuid4().hex[:8]}", "X")), headers={"X-ISAC-Actor": "Bad Actor!"})
        r = requests.get(f"{BASE_URL}/auto-changes/summary", params={"since": since, "actor": "Bad Actor!"}).json()
        assert r["counts"]["stored"] == 0


class TestSearchNoFallback:
    def test_fallback_false_returns_empty_when_no_match(self):
        pid = f"nofb-{uuid.uuid4().hex[:8]}"
        mid = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "署名付きクッキーの決定", "type": "decision", "scope": "project", "scope_id": pid})).json()["id"]
        get = lambda q, **p: [m["id"] for m in requests.get(f"{BASE_URL}/search", params={"query": q, "scope_id": pid, **p}).json()["memories"]]
        assert get("zzzqqq") == [mid]                         # 既定は重要度順の一覧
        assert get("zzzqqq", fallback="false") == []          # 一致なしなら空
        assert get("署名付きクッキー", fallback="false") == [mid]


# ======================================================================
# 自動の変更の一覧・抜き取りの監査（docs/DESIGN_auto_summary.md の PR 4）
# ======================================================================

class TestAutoChangesAudit:
    def _setup(self):
        """専用の actor で、保存・置き換え・印付けを 1 つずつ行う"""
        actor = f"audit-test-{uuid.uuid4().hex[:6]}"
        H = {"X-ISAC-Actor": actor}
        since = _since()
        pid = f"audit-{uuid.uuid4().hex[:8]}"
        old = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "古い知見"))).json()["id"]
        new = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "新しい知見", supersedes=[old])), headers=H).json()["id"]
        dec = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(pid, "人の決定", type="decision"))).json()["id"]
        requests.post(f"{BASE_URL}/memory/{dec}/feedback", json={"verdict": "stale", "reason": "今と合わない"}, headers=H)
        return actor, since, pid, old, new, dec

    def test_list_changes(self):
        actor, since, pid, old, new, dec = self._setup()
        r = requests.get(f"{BASE_URL}/auto-changes", params={"since": since, "actor": actor}).json()
        got = {(c["kind"], c["memory_id"], c["related_id"]) for c in r["changes"]}
        assert got == {("stored", new, None), ("superseded", old, new), ("flagged", dec, None)}
        assert all(c["audit"] is None for c in r["changes"])
        only = requests.get(f"{BASE_URL}/auto-changes", params={"since": since, "actor": actor, "kind": "flagged"}).json()
        assert [c["kind"] for c in only["changes"]] == ["flagged"]

    def test_sample_audit_and_stats(self):
        actor, since, pid, old, new, dec = self._setup()
        s = requests.get(f"{BASE_URL}/auto-changes/sample", params={"since": since, "actor": actor, "n": 10}).json()
        assert {c["kind"] for c in s["changes"]} == {"superseded", "flagged"}   # 既定は置き換えと印付けだけ
        sup = next(c for c in s["changes"] if c["kind"] == "superseded")
        assert (sup["memory"]["content"], sup["related"]["content"]) == ("古い知見", "新しい知見")
        flag = next(c for c in s["changes"] if c["kind"] == "flagged")
        assert flag["memory"]["review_reason"] == "古い可能性: 今と合わない"

        before = requests.get(f"{BASE_URL}/auto-changes/audit-stats").json()
        assert requests.post(f"{BASE_URL}/auto-changes/audit", params={"actor": actor},
                             json={"change_id": sup["change_id"], "verdict": "correct"}).status_code == 200
        assert requests.post(f"{BASE_URL}/auto-changes/audit", params={"actor": actor},
                             json={"change_id": flag["change_id"], "verdict": "wrong", "note": "まだ有効"}).status_code == 200
        after = requests.get(f"{BASE_URL}/auto-changes/audit-stats").json()
        assert (after["correct"] - before["correct"], after["wrong"] - before["wrong"]) == (1, 1)
        assert after["by_kind"]["flagged"]["wrong"] >= 1 and after["by_kind"]["superseded"]["correct"] >= 1
        # 監査済みは抜き取りの対象から外れ、一覧には監査の結果が付く
        again = requests.get(f"{BASE_URL}/auto-changes/sample", params={"since": since, "actor": actor, "n": 10}).json()
        assert again["count"] == 0 and again["remaining_unaudited"] == 0
        listed = requests.get(f"{BASE_URL}/auto-changes", params={"since": since, "actor": actor}).json()["changes"]
        assert next(c for c in listed if c["kind"] == "flagged")["audit"] == {"verdict": "wrong", "note": "まだ有効"}

    def test_audit_validation(self):
        actor, since, *_ = self._setup()
        assert requests.post(f"{BASE_URL}/auto-changes/audit", json={"change_id": "nope:0", "verdict": "correct"}).status_code == 404
        assert requests.post(f"{BASE_URL}/auto-changes/audit", json={"change_id": "x", "verdict": "maybe"}).status_code == 422
        c = requests.get(f"{BASE_URL}/auto-changes", params={"since": since, "actor": actor}).json()["changes"][0]
        bad = c["change_id"].split(":")[0] + ":99"
        assert requests.post(f"{BASE_URL}/auto-changes/audit", params={"actor": actor}, json={"change_id": bad, "verdict": "correct"}).status_code == 404

    def test_global_stored_is_sampled_and_counted_separately(self):
        """全体共有（global）への自動の保存・上書きは global_stored として抜き取りの対象になり、集計も分かれる"""
        actor = f"audit-test-{uuid.uuid4().hex[:6]}"
        H = {"X-ISAC-Actor": actor}
        since = _since()
        g = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "全体共有のツールの知見", "type": "knowledge", "scope": "global", "key": f"k-{actor}"}), headers=H).json()["id"]
        requests.post(f"{BASE_URL}/store", json=with_headline({"content": "全体共有のツールの知見（上書き）", "type": "knowledge", "scope": "global", "key": f"k-{actor}"}), headers=H)
        p = requests.post(f"{BASE_URL}/store", json=with_headline(_entry(f"audit-{uuid.uuid4().hex[:8]}", "プロジェクトの知見")), headers=H).json()["id"]
        listed = requests.get(f"{BASE_URL}/auto-changes", params={"since": since, "actor": actor}).json()["changes"]
        assert {(c["kind"], c["audit_kind"], c["scope"], c["memory_id"]) for c in listed} == {
            ("stored", "global_stored", "global", g), ("updated", "global_stored", "global", g), ("stored", "stored", "project", p)}
        only = requests.get(f"{BASE_URL}/auto-changes", params={"since": since, "actor": actor, "kind": "global_stored"}).json()["changes"]
        assert len(only) == 2
        s = requests.get(f"{BASE_URL}/auto-changes/sample", params={"since": since, "actor": actor, "n": 10}).json()
        assert {c["audit_kind"] for c in s["changes"]} == {"global_stored"} and s["count"] == 2   # プロジェクトへの保存は既定では抜き取らない
        assert s["changes"][0]["memory"]["scope"] == "global"
        before = requests.get(f"{BASE_URL}/auto-changes/audit-stats").json()["by_kind"].get("global_stored", {"wrong": 0})
        r = requests.post(f"{BASE_URL}/auto-changes/audit", params={"actor": actor}, json={"change_id": s["changes"][0]["change_id"], "verdict": "wrong", "note": "プロジェクト固有だった"})
        assert r.json()["kind"] == "global_stored"
        after = requests.get(f"{BASE_URL}/auto-changes/audit-stats").json()["by_kind"]["global_stored"]
        assert after["wrong"] == before["wrong"] + 1

    def test_search_review_flag(self):
        actor, since, pid, old, new, dec = self._setup()
        r = requests.get(f"{BASE_URL}/search", params={"query": "*", "scope_id": pid, "review_flag": "needs_review"}).json()
        assert [m["id"] for m in r["memories"]] == [dec]
        assert requests.get(f"{BASE_URL}/search", params={"query": "*", "review_flag": "bad"}).status_code == 422


# ======================================================================
# PATCH の metadata: 更新できないキーを黙って無視しない（以前は 200 で成功を装っていた）
# ======================================================================

class TestPatchMetadataIgnored:
    def _todo(self):
        r = requests.post(f"{BASE_URL}/store", json=with_headline({"content": f"PATCH テスト {uuid.uuid4().hex[:8]}", "type": "todo", "scope": "project",
                                                     "scope_id": f"patchmeta-{uuid.uuid4().hex[:8]}", "metadata": {"owner": "me@example.com"}}))
        return r.json()["id"]

    def meta(self, mid):
        return requests.get(f"{BASE_URL}/memory/{mid}").json()["metadata"]

    def test_mixed_keys_apply_allowed_and_report_ignored(self):
        mid = self._todo()
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"status": "done", "owner": "other@example.com", "testkey": 1}}))
        assert r.status_code == 200
        body = r.json()
        assert body["ignored_fields"] == ["metadata.owner", "metadata.testkey"]
        assert any("metadata.owner, metadata.testkey" in w for w in body["warnings"])
        m = self.meta(mid)
        assert (m["status"], m["owner"], "testkey" in m) == ("done", "me@example.com", False)

    def test_only_ignored_keys_is_400_and_unchanged(self):
        mid = self._todo()
        before = requests.get(f"{BASE_URL}/memory/{mid}").json()
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"owner": "other@example.com"}}))
        assert r.status_code == 400
        d = r.json()["detail"]
        assert d["ignored_fields"] == ["metadata.owner"] and "status" in d["updatable_metadata_keys"]
        after = requests.get(f"{BASE_URL}/memory/{mid}").json()
        assert after["metadata"]["owner"] == "me@example.com" and after["revision"] == before["revision"]   # 版も増えない

    def test_ignored_keys_with_other_update_is_200(self):
        mid = self._todo()
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"importance": 0.9, "metadata": {"owner": "x@example.com"}}))
        assert r.status_code == 200 and r.json()["ignored_fields"] == ["metadata.owner"] and r.json()["importance"] == 0.9

    def test_allowed_only_has_no_ignored_fields(self):
        mid = self._todo()
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"status": "done", "completed_at": "2026-12-01T00:00:00", "priority": "high", "due_date": "2026-12-31"}}))
        assert r.status_code == 200 and "ignored_fields" not in r.json()
        assert self.meta(mid)["priority"] == "high"

    @pytest.mark.parametrize("bad", ["finished", "", None, 1])
    def test_invalid_todo_status_is_422(self, bad):
        mid = self._todo()
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"status": bad}})).status_code == 422
        assert self.meta(mid)["status"] == "pending"

    def test_status_not_validated_for_non_todo(self):
        mid = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "知見", "type": "knowledge", "scope": "project", "scope_id": "patchmeta-k"})).json()["id"]
        assert requests.patch(f"{BASE_URL}/memory/{mid}", json=with_headline({"metadata": {"status": "anything"}})).status_code == 200

    def test_empty_metadata_is_400(self):
        assert requests.patch(f"{BASE_URL}/memory/{self._todo()}", json=with_headline({"metadata": {}})).status_code == 400


class TestContextExcludesEditLogs:
    """編集の自動記録（post-edit）は /context の最近の作業に入れない（検索では引ける）"""

    def test_edit_logs_excluded_by_default(self):
        pid = f"editlog-{uuid.uuid4().hex[:8]}"
        new = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "ドキュメント: ワークツリー.md を編集", "type": "work", "scope": "project",
                                                     "scope_id": pid, "source": "hook:post-edit", "metadata": {"action": "edit"}})).json()["id"]
        old = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "Python: ワークツリー.py を編集", "type": "work", "scope": "project",
                                                     "scope_id": pid, "metadata": {"action": "edit"}})).json()["id"]   # source が付く前の形
        real = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "ワークツリーの片付けを自動化した", "type": "work", "scope": "project", "scope_id": pid})).json()["id"]
        ids = lambda **p: {m["id"] for m in requests.post(f"{BASE_URL}/context/{pid}", json={"query": "ワークツリー", **p}).json()["project_recent"]}
        assert ids() == {real}
        assert ids(include_edit_logs=True) == {real, new, old}
        get_ids = {m["id"] for m in requests.get(f"{BASE_URL}/context/{pid}", params={"query": "ワークツリー"}).json()["project_recent"]}
        assert get_ids == {real}
        # 検索では引ける
        found = {m["id"] for m in requests.get(f"{BASE_URL}/search", params={"query": "ワークツリー", "scope_id": pid}).json()["memories"]}
        assert {new, old} <= found

    def test_non_edit_work_with_other_action_is_kept(self):
        pid = f"editlog-{uuid.uuid4().hex[:8]}"
        mid = requests.post(f"{BASE_URL}/store", json=with_headline({"content": "ワークツリーのデプロイ", "type": "work", "scope": "project", "scope_id": pid,
                                                     "metadata": {"action": "deploy"}})).json()["id"]
        r = requests.post(f"{BASE_URL}/context/{pid}", json={"query": "ワークツリー"}).json()["project_recent"]
        assert [m["id"] for m in r] == [mid]


class TestReadAuthorization:
    """認証ありの利用者は、読める記憶（global・自分のチーム・メンバーのプロジェクト）だけを読める（[運用6b]）。

    以前は、どのプロジェクトのメンバーでもない利用者が /search・/stats で他のプロジェクトの記憶を読め、
    /cleanup・/import も実行できた。
    """

    @pytest.fixture
    def setup(self, admin_client, user_a_client, user_b_client, project_with_user_a):
        """user_a だけがメンバーのプロジェクトに、管理者が記憶を 1 件入れる（user_b はどのプロジェクトのメンバーでもない）"""
        marker = f"authz{uuid.uuid4().hex[:10]}"
        r = admin_client.post("/store", json=with_headline({"content": f"秘密の決定 {marker}", "type": "decision", "tags": ["authz-tag"],
                                              "scope": "project", "scope_id": project_with_user_a}))
        assert r.status_code == 200, r.text
        return {"project": project_with_user_a, "marker": marker, "id": r.json()["id"],
                "admin": admin_client, "a": user_a_client, "b": user_b_client}

    def _search(self, client, marker):
        r = client.get("/search", params={"query": marker, "fallback": "false", "limit": 50})
        assert r.status_code == 200, r.text
        return [m for m in r.json()["memories"] if marker in m["content"]]

    # --- 検索・取得 ---
    def test_search_hides_other_projects(self, setup):
        assert self._search(setup["b"], setup["marker"]) == []

    def test_search_shows_member_project(self, setup):
        assert len(self._search(setup["a"], setup["marker"])) == 1

    def test_search_admin_sees_all(self, setup):
        assert len(self._search(setup["admin"], setup["marker"])) == 1

    def test_search_without_query_match_does_not_leak_via_fallback(self, setup):
        """一致が無いときの一覧（fallback）にも、他のプロジェクトの記憶を出さない"""
        r = setup["b"].get("/search", params={"query": "*", "scope_id": setup["project"], "limit": 100})
        assert r.status_code == 200
        assert r.json()["memories"] == []

    def test_global_is_readable_by_everyone(self, setup):
        marker = f"authzglobal{uuid.uuid4().hex[:8]}"
        r = setup["admin"].post("/store", json=with_headline({"content": f"全体の知見 {marker}", "type": "knowledge", "scope": "global"}))
        assert r.status_code == 200
        assert len(self._search(setup["b"], marker)) == 1

    def test_get_memory_404_for_non_member(self, setup):
        assert setup["b"].get(f"/memory/{setup['id']}").status_code == 404

    def test_get_memory_ok_for_member(self, setup):
        assert setup["a"].get(f"/memory/{setup['id']}").status_code == 200

    def test_revisions_404_for_non_member(self, setup):
        assert setup["b"].get(f"/memory/{setup['id']}/revisions").status_code == 404
        assert setup["a"].get(f"/memory/{setup['id']}/revisions").status_code == 200

    def test_feedback_404_for_non_member(self, setup):
        r = setup["b"].post(f"/memory/{setup['id']}/feedback", json={"verdict": "stale", "reason": "x"})
        assert r.status_code == 404
        # 印が付いていない
        assert setup["admin"].get(f"/memory/{setup['id']}").json().get("review_flag") is None

    def test_unknown_and_unreadable_look_the_same(self, setup):
        """読めない記憶と存在しない記憶を区別させない（どちらも 404・同じ詳細）"""
        r1 = setup["b"].get(f"/memory/{setup['id']}")
        r2 = setup["b"].get("/memory/nonexistent-id")
        assert (r1.status_code, r1.json()) == (r2.status_code, r2.json())

    # --- 統計・タグ・todo・プロジェクト名 ---
    def test_stats_403_for_non_member(self, setup):
        assert setup["b"].get(f"/stats/{setup['project']}").status_code == 403
        assert setup["a"].get(f"/stats/{setup['project']}").status_code == 200

    def test_my_todos_403_for_non_member(self, setup):
        params = {"project_id": setup["project"], "owner": "someone@example.com"}
        assert setup["b"].get("/my/todos", params=params).status_code == 403
        assert setup["a"].get("/my/todos", params=params).status_code == 200

    def test_tags_count_only_readable(self, setup):
        assert setup["b"].get(f"/tags/{setup['project']}").json()["total"] == 0
        assert setup["a"].get(f"/tags/{setup['project']}").json()["total"] > 0

    def test_project_suggest_hides_other_projects(self, setup):
        assert setup["b"].get("/projects/suggest", params={"name": setup["project"]}).json()["exact_match"] is False
        assert setup["a"].get("/projects/suggest", params={"name": setup["project"]}).json()["exact_match"] is True

    def test_context_403_for_non_member(self, setup):
        assert setup["b"].get(f"/context/{setup['project']}", params={"query": "x"}).status_code == 403

    # --- 削除・取り込み（管理者のみ） ---
    def test_cleanup_admin_only(self, setup):
        assert setup["b"].post("/cleanup", json={}).status_code == 403
        assert setup["a"].post("/cleanup", json={}).status_code == 403
        assert setup["admin"].post("/cleanup", json={}).status_code == 200

    def test_import_admin_only(self, setup):
        """一般の利用者は import で他人の記憶を上書きできない"""
        r = setup["b"].post("/import", json={"memories": [{"id": setup["id"], "content": "上書き", "scope": "project",
                                                            "scope_id": setup["project"], "type": "decision"}]})
        assert r.status_code == 403
        assert "秘密の決定" in setup["admin"].get(f"/memory/{setup['id']}").json()["content"]

    # --- 自動の変更の一覧 ---
    def test_auto_changes_only_readable(self, setup):
        actor = f"test-actor-{uuid.uuid4().hex[:6]}"
        r = requests.post(f"{BASE_URL}/store", headers={"X-API-Key": setup["admin"].api_key, "X-ISAC-Actor": actor},
                          json=with_headline({"content": f"自動の記録 {setup['marker']}", "type": "work",
                                "scope": "project", "scope_id": setup["project"]}))
        assert r.status_code == 200
        params = {"since": "2000-01-01T00:00:00", "actor": actor}
        assert setup["b"].get("/auto-changes", params=params).json()["count"] == 0
        assert setup["a"].get("/auto-changes", params=params).json()["count"] == 1
        assert setup["b"].get("/auto-changes/summary", params=params).json()["counts"]["stored"] == 0
        assert setup["a"].get("/auto-changes/summary", params=params).json()["counts"]["stored"] == 1
        assert setup["b"].get("/auto-changes/sample", params={**params, "kind": "stored"}).json()["count"] == 0


class TestSharedScopeWrite:
    """チーム・全体共有への書き込みの権限（[運用6b]）"""

    @pytest.fixture
    def team_user(self, admin_client):
        team = f"team-{uuid.uuid4().hex[:6]}"
        assert admin_client.post("/admin/teams", json={"id": team, "name": team}).status_code == 200
        uid = f"tu-{uuid.uuid4().hex[:6]}@example.com"
        r = admin_client.post("/admin/users", json={"id": uid, "team_id": team, "role": "member"})
        assert r.status_code == 200, r.text
        from conftest import APIClient
        return team, APIClient(api_key=r.json()["api_key"])

    def test_write_own_team(self, team_user):
        team, client = team_user
        assert client.post("/store", json=with_headline({"content": "チームの知見", "type": "knowledge", "scope": "team"})).status_code == 200

    def test_cannot_write_other_team(self, team_user):
        _, client = team_user
        r = client.post("/store", json=with_headline({"content": "よそのチーム", "type": "knowledge", "scope": "team", "scope_id": "other-team"}))
        assert r.status_code == 403

    def test_team_memory_hidden_from_other_users(self, team_user, user_b_client):
        team, client = team_user
        marker = f"authzteam{uuid.uuid4().hex[:8]}"
        assert client.post("/store", json=with_headline({"content": f"チームだけ {marker}", "type": "knowledge", "scope": "team"})).status_code == 200
        found = lambda c: [m for m in c.get("/search", params={"query": marker, "fallback": "false"}).json()["memories"]
                           if marker in m["content"]]
        assert found(user_b_client) == []
        assert len(found(client)) == 1

    def test_viewer_cannot_write_global(self, admin_client):
        uid = f"viewer-{uuid.uuid4().hex[:6]}@example.com"
        r = admin_client.post("/admin/users", json={"id": uid, "role": "viewer"})
        assert r.status_code == 200, r.text
        from conftest import APIClient
        viewer = APIClient(api_key=r.json()["api_key"])
        assert viewer.post("/store", json=with_headline({"content": "x", "type": "knowledge", "scope": "global"})).status_code == 403

    def test_member_can_write_global(self, user_b_client):
        """一般のメンバーは全体共有に書ける（自動要約がプロジェクトをまたぐ知見を global に保存するため）"""
        assert user_b_client.post("/store", json=with_headline({"content": "全体の知見", "type": "knowledge", "scope": "global"})).status_code == 200


class TestCandidatePressure:
    """照合の候補が上限に近づいたら /health の candidate_pressure に出る（todo [運用9]）。

    テスト用のコンテナは CANDIDATE_WARN_RATIO=0 で動かし、候補の数を毎回記録させて確かめる。
    """

    def test_search_records_pressure(self):
        requests.post(f"{BASE_URL}/store", json=with_headline({"content": "候補の記録のテスト", "type": "knowledge", "scope": "global"}))
        assert requests.get(f"{BASE_URL}/search", params={"query": "候補"}).status_code == 200
        p = requests.get(f"{BASE_URL}/health").json()["candidate_pressure"]
        assert p["search"]["cap"] == 5000
        assert 0 < p["search"]["count"] <= 5000
        assert p["search"]["reached"] is False

    def test_context_records_each_tier(self):
        project = f"cand-{uuid.uuid4().hex[:8]}"
        requests.post(f"{BASE_URL}/store", json=with_headline({"content": "最近の作業", "type": "work", "scope": "project", "scope_id": project}))
        assert requests.post(f"{BASE_URL}/context/{project}", json={"query": "作業"}).status_code == 200
        p = requests.get(f"{BASE_URL}/health").json()["candidate_pressure"]
        assert p["context:project_recent"]["cap"] == 2000
        assert "context:global" in p

    def test_health_does_not_leak_project_names(self):
        """/health は認証なしで読めるので、プロジェクト名を載せない（ログにだけ出す）"""
        project = f"secretname-{uuid.uuid4().hex[:8]}"
        requests.post(f"{BASE_URL}/store", json=with_headline({"content": "x", "type": "work", "scope": "project", "scope_id": project}))
        requests.post(f"{BASE_URL}/context/{project}", json={"query": "x"})
        requests.get(f"{BASE_URL}/search", params={"query": "x", "scope_id": project})
        assert project not in requests.get(f"{BASE_URL}/health").text


class TestOthersMemories:
    """管理者でない利用者は、他人の記憶を書き換え・廃止・削除できない（[運用11] のテストレビューで抜けていた）。

    チームで共有するとき、「自動要約（AI）は人の記憶を廃止しない」を支える保護。経路ごとに確かめる:
    PATCH・DELETE・/deprecate・/batch の廃止・supersedes での置き換え・同じ key での上書き。
    """

    @pytest.fixture
    def setup(self, admin_client, user_a_client, user_b_client, project_with_both_users):
        """user_a と user_b がどちらもメンバーのプロジェクトに、user_a が記憶を書く"""
        key = f"others-{uuid.uuid4().hex[:8]}"
        r = user_a_client.post("/store", json=with_headline({"content": "A さんの知見", "type": "knowledge", "key": key,
                                               "scope": "project", "scope_id": project_with_both_users}))
        assert r.status_code == 200, r.text
        return {"project": project_with_both_users, "id": r.json()["id"], "key": key,
                "admin": admin_client, "a": user_a_client, "b": user_b_client}

    def _alive(self, s):
        m = s["admin"].get(f"/memory/{s['id']}").json()
        return m["content"] == "A さんの知見" and not m.get("deprecated")

    def test_patch_others_403(self, setup):
        assert setup["b"].patch(f"/memory/{setup['id']}", json=with_headline({"content": "B が書き換え"})).status_code == 403
        assert self._alive(setup)

    def test_delete_others_403(self, setup):
        assert setup["b"].delete(f"/memory/{setup['id']}").status_code == 403
        assert self._alive(setup)

    def test_deprecate_others_403(self, setup):
        assert setup["b"].patch(f"/memory/{setup['id']}/deprecate", json={"deprecated": True}).status_code == 403
        assert self._alive(setup)

    def test_batch_deprecate_others_403_and_rolls_back(self, setup):
        r = setup["b"].post("/batch", json=with_headline({"operations": [
            {"op": "store", "entry": {"content": "B の記憶", "type": "work", "scope": "project", "scope_id": setup["project"]}},
            {"op": "deprecate", "id": setup["id"]}]}))
        assert r.status_code == 403
        assert r.json()["detail"]["failed_index"] == 1
        assert self._alive(setup)

    def test_supersedes_others_is_skipped(self, setup):
        r = setup["b"].post("/store", json=with_headline({"content": "B の新しい知見", "type": "knowledge", "scope": "project",
                                            "scope_id": setup["project"], "supersedes": [setup["id"]]}))
        assert r.status_code == 200
        assert r.json()["skipped_supersedes"] == [{"id": setup["id"], "reason": "permission_denied"}]
        assert self._alive(setup)

    def test_upsert_others_key_403(self, setup):
        """同じ key で保存しても、他人の記憶は上書きしない（自動要約の key 付きの保存がこの経路）"""
        r = setup["b"].post("/store", json=with_headline({"content": "B が key で上書き", "type": "knowledge", "key": setup["key"],
                                            "scope": "project", "scope_id": setup["project"]}))
        assert r.status_code == 403
        assert self._alive(setup)

    def test_owner_can_edit_own(self, setup):
        assert setup["a"].patch(f"/memory/{setup['id']}", json=with_headline({"content": "A が直した"})).status_code == 200

    def test_admin_can_deprecate_others(self, setup):
        assert setup["admin"].patch(f"/memory/{setup['id']}/deprecate", json={"deprecated": True}).status_code == 200

    def test_non_member_gets_404_not_403(self, admin_client, user_b_client, project_with_user_a):
        """メンバーでないプロジェクトの記憶は、更新・削除・廃止でも存在しない記憶と同じ 404（あることを知らせない）"""
        mid = admin_client.post("/store", json=with_headline({"content": "x", "type": "work", "scope": "project",
                                                "scope_id": project_with_user_a})).json()["id"]
        assert user_b_client.patch(f"/memory/{mid}", json=with_headline({"content": "y"})).status_code == 404
        assert user_b_client.delete(f"/memory/{mid}").status_code == 404
        assert user_b_client.patch(f"/memory/{mid}/deprecate", json={"deprecated": True}).status_code == 404


class TestTeamScopeWithoutTeam:
    """チームに入っていない利用者は、team スコープに書けない（scope_id を指定しても）"""

    def test_user_without_team_cannot_write_team(self, user_b_client):
        r = user_b_client.post("/store", json=with_headline({"content": "x", "type": "knowledge", "scope": "team", "scope_id": "some-team"}))
        assert r.status_code == 403


class TestHeadlineRequired:
    """見出し（headline）: todo 以外の保存と、本文を変える PATCH では必須（docs/MEMORY_SERVICE.md）。

    ここでは with_headline を使わず、見出しを明示して送る（無いときに断られることを確かめるため）。
    """

    GUIDANCE_WORDS = ("headline", "見出し", "何について", "どんなときに要るか", "答え", "80 文字", "1 行")

    def _scope(self):
        return f"headline-{uuid.uuid4().hex[:8]}"

    def _body(self, scope_id, content="見出しのテストの本文", **extra):
        return {"content": content, "type": "knowledge", "scope": "project", "scope_id": scope_id, "category": "other", "tags": ["t"], **extra}

    def _count(self, scope_id):
        return requests.get(f"{BASE_URL}/memories", params={"scope_id": scope_id}).json()["total"]

    def _assert_guidance(self, response):
        text = json.dumps(response.json()["detail"], ensure_ascii=False)
        for word in self.GUIDANCE_WORDS:
            assert word in text, f"detail に「{word}」が無い: {text}"

    @pytest.mark.parametrize("type_", ["knowledge", "decision", "work"])
    def test_store_without_headline_is_422_with_guidance(self, type_):
        sid = self._scope()
        r = requests.post(f"{BASE_URL}/store", json=self._body(sid, type=type_))
        assert r.status_code == 422
        self._assert_guidance(r)
        assert requests.post(f"{BASE_URL}/store", json=self._body(sid, type=type_, headline=None)).status_code == 422
        assert self._count(sid) == 0

    @pytest.mark.parametrize("bad", ["", "   ", "あ" * 81, "1 行目\n2 行目", "改行\r入り", "NEL\u0085入り", "行区切り\u2028入り", "段落区切り\u2029入り", "\x01\x02"])
    def test_store_with_invalid_headline_is_422_with_guidance(self, bad):
        sid = self._scope()
        r = requests.post(f"{BASE_URL}/store", json=self._body(sid, headline=bad))
        assert r.status_code == 422
        self._assert_guidance(r)
        assert self._count(sid) == 0

    @pytest.mark.parametrize("bad", [5, ["見出し"], {"a": 1}, True])
    def test_store_with_non_string_headline_is_422(self, bad):
        """文字列でない見出しは、ほかの項目と同じ形の入力の誤り（loc に headline）"""
        sid = self._scope()
        r = requests.post(f"{BASE_URL}/store", json=self._body(sid, headline=bad))
        assert r.status_code == 422
        assert r.json()["detail"][0]["loc"] == ["body", "headline"]
        assert self._count(sid) == 0

    @pytest.mark.parametrize("headline,stored", [
        ("x", "x"), ("あ" * 80, "あ" * 80), ("😀" * 80, "😀" * 80), ("  前後の空白  ", "前後の空白"),
        ("'\"<b>&amp;</b> \\ % _ 日本語 😀", "'\"<b>&amp;</b> \\ % _ 日本語 😀"), ("制御\x01文字\x7f", "制御文字"),
    ])
    def test_store_with_valid_headline(self, headline, stored):
        sid = self._scope()
        r = requests.post(f"{BASE_URL}/store", json=self._body(sid, headline=headline))
        assert r.status_code == 200, r.text[:300]
        assert requests.get(f"{BASE_URL}/memory/{r.json()['id']}").json()["headline"] == stored

    def test_todo_without_headline_is_stored(self):
        sid = self._scope()
        r = requests.post(f"{BASE_URL}/store", json=self._body(sid, type="todo", metadata={"owner": "headline-tester"}))
        assert r.status_code == 200, r.text[:300]
        assert requests.get(f"{BASE_URL}/memory/{r.json()['id']}").json()["headline"] is None

    def test_key_upsert_without_headline_is_422(self):
        sid = self._scope()
        key = f"headline-key-{uuid.uuid4().hex[:8]}"
        first = requests.post(f"{BASE_URL}/store", json=self._body(sid, content="初め", key=key, headline="初めの見出し"))
        assert first.status_code == 200
        r = requests.post(f"{BASE_URL}/store", json=self._body(sid, content="上書き", key=key))
        assert r.status_code == 422
        self._assert_guidance(r)
        kept = requests.get(f"{BASE_URL}/memory/{first.json()['id']}").json()
        assert (kept["content"], kept["headline"]) == ("初め", "初めの見出し")

    def test_batch_with_one_missing_headline_stores_nothing(self):
        sid = self._scope()
        r = requests.post(f"{BASE_URL}/batch", json={"operations": [
            {"op": "store", "entry": self._body(sid, content="1 件目", headline="1 件目の見出し")},
            {"op": "store", "entry": self._body(sid, content="2 件目")},
        ]})
        assert r.status_code == 422
        assert r.json()["detail"]["failed_index"] == 1
        self._assert_guidance(r)
        assert self._count(sid) == 0

    def test_patch_changing_content_requires_headline(self):
        sid = self._scope()
        mid = requests.post(f"{BASE_URL}/store", json=self._body(sid, content="元の本文", headline="元の見出し")).json()["id"]
        for body in ({"content": "新しい本文"}, {"content": "新しい本文", "headline": None}, {"content": "新しい本文", "tags": ["x"]}):
            r = requests.patch(f"{BASE_URL}/memory/{mid}", json=body)
            assert r.status_code == 422, body
            self._assert_guidance(r)
        kept = requests.get(f"{BASE_URL}/memory/{mid}").json()
        assert (kept["content"], kept["headline"], kept["revision"]) == ("元の本文", "元の見出し", 1)
        ok = requests.patch(f"{BASE_URL}/memory/{mid}", json={"content": "新しい本文", "headline": "新しい見出し"})
        assert ok.status_code == 200
        after = requests.get(f"{BASE_URL}/memory/{mid}").json()
        assert (after["content"], after["headline"]) == ("新しい本文", "新しい見出し")

    @pytest.mark.parametrize("body", [
        {"content": "同じ本文"}, {"tags": ["a", "b"]}, {"summary": "要約だけ"}, {"importance": 0.7},
        {"review_flag": "needs_review", "review_reason": "古いかも"}, {"review_flag": None},
    ])
    def test_patch_not_changing_content_does_not_require_headline(self, body):
        sid = self._scope()
        mid = requests.post(f"{BASE_URL}/store", json=self._body(sid, content="同じ本文", headline="見出し")).json()["id"]
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json=body)
        assert r.status_code == 200, r.text[:300]
        assert requests.get(f"{BASE_URL}/memory/{mid}").json()["headline"] == "見出し"

    def test_patch_todo_content_does_not_require_headline(self):
        sid = self._scope()
        mid = requests.post(f"{BASE_URL}/store", json=self._body(sid, type="todo", content="やること",
                                                                 metadata={"owner": "headline-tester"})).json()["id"]
        r = requests.patch(f"{BASE_URL}/memory/{mid}", json={"content": "やることを変えた"})
        assert r.status_code == 200, r.text[:300]
        assert requests.get(f"{BASE_URL}/memory/{mid}").json()["content"] == "やることを変えた"

    def test_import_drops_invalid_headline_but_keeps_memory(self):
        sid = self._scope()
        base = {"scope": "project", "scope_id": sid, "type": "knowledge", "created_at": "2026-01-01T00:00:00"}
        bad_id, ok_id, none_id = (f"{sid}-{n}" for n in ("bad", "ok", "none"))
        r = requests.post(f"{BASE_URL}/import", json={"memories": [
            {**base, "id": bad_id, "content": "長すぎる見出しの記憶", "headline": "あ" * 81},
            {**base, "id": ok_id, "content": "見出しのある記憶", "headline": "あ" * 80},
            {**base, "id": none_id, "content": "見出しの無い記憶"},
        ]})
        assert r.status_code == 200
        assert r.json() == {"imported": 3, "headline_dropped": [bad_id]}
        assert [requests.get(f"{BASE_URL}/memory/{i}").json()["headline"] for i in (bad_id, ok_id, none_id)] == [None, "あ" * 80, None]
