"""
ISAC Memory Service テスト用 pytest 設定

テスト実行前に必要な環境:
    cd memory-service
    docker compose -p isac-memory-test -f docker-compose.test.yml up -d --build
"""

import atexit
import os
import shutil
import tempfile
import pytest
import requests
from dataclasses import dataclass
from typing import Optional

# テストを、流す人の個人の設定から切り離す（tests/_isolate.sh と同じ考え方）。
# テストのモジュールより先に読まれるので、モジュールの読み込み時に ISAC_GLOBAL_DIR を見るスクリプト（自動要約のワーカーなど）にも効く。
# - ~/.isac/config.yaml の memory_api_key・環境変数 ISAC_MEMORY_API_KEY: テスト用の Memory Service に本物のキーが送られ 401 になる
# - 環境変数 MEMORY_SERVICE_URL: 本番に向けている人だと、テストが本番に書き込む（使うテストは自分で設定する）
for _name in ("ISAC_MEMORY_API_KEY", "MEMORY_SERVICE_URL", "NOTION_API_TOKEN", "CONTEXT7_API_KEY"):
    os.environ.pop(_name, None)
_ISOLATED_GLOBAL_DIR = tempfile.mkdtemp(prefix="isac-test-global-")
os.environ["ISAC_GLOBAL_DIR"] = _ISOLATED_GLOBAL_DIR
atexit.register(shutil.rmtree, _ISOLATED_GLOBAL_DIR, ignore_errors=True)

# テスト設定
BASE_URL = os.getenv("ISAC_TEST_URL", "http://localhost:8200")
ADMIN_API_KEY = os.getenv("ISAC_TEST_ADMIN_KEY", "isac_test_admin_key_12345")
DEFAULT_TIMEOUT = 30  # 全リクエストのデフォルトタイムアウト（秒）


# テストで保存する記憶の見出し（todo 以外の保存と、本文を変える PATCH では必須。docs/MEMORY_SERVICE.md）
TEST_HEADLINE = "テストで保存した記憶。テストの動きを確かめるときに要る"


def with_headline(payload):
    """保存の本文に、テスト用の見出しを足して返す（渡した辞書は変えない）。

    - /store・PATCH の本文: content があり、type が todo でなく、headline の項目が無ければ足す
    - /batch の本文: operations の store 操作の entry に、同じ決まりで足す
    headline の項目が（null でも）すでにあれば変えない（見出しの無い保存が断られることを確かめるテストのため）。
    サーバの必須を外す仕組みではない（サーバは見出しの無い保存を、どのテストでも断る）。
    """
    if not isinstance(payload, dict):
        return payload
    if isinstance(payload.get("operations"), list):
        operations = [
            {**op, "entry": with_headline(op["entry"])} if isinstance(op, dict) and isinstance(op.get("entry"), dict) else op
            for op in payload["operations"]
        ]
        return {**payload, "operations": operations}
    if "content" in payload and payload.get("type") != "todo" and "headline" not in payload:
        return {**payload, "headline": TEST_HEADLINE}
    return payload


@pytest.fixture(autouse=True, scope="session")
def _set_default_timeout():
    """全テストの requests 呼び出しにデフォルトタイムアウトを設定"""
    original_send = requests.Session.send

    def patched_send(self, request, **kwargs):
        kwargs.setdefault("timeout", DEFAULT_TIMEOUT)
        return original_send(self, request, **kwargs)

    requests.Session.send = patched_send
    yield
    requests.Session.send = original_send


@dataclass
class UserInfo:
    """テストユーザー情報"""
    user_id: str
    api_key: str
    role: str = "member"


class APIClient:
    """テスト用 API クライアント"""

    def __init__(self, api_key: Optional[str] = None):
        self.api_key = api_key
        self.base_url = BASE_URL

    def _headers(self) -> dict:
        if self.api_key:
            return {"X-API-Key": self.api_key, "Content-Type": "application/json"}
        return {"Content-Type": "application/json"}

    def post(self, path: str, json: dict, timeout: int = DEFAULT_TIMEOUT) -> requests.Response:
        return requests.post(f"{self.base_url}{path}", json=json, headers=self._headers(), timeout=timeout)

    def get(self, path: str, params: dict = None, timeout: int = DEFAULT_TIMEOUT) -> requests.Response:
        return requests.get(f"{self.base_url}{path}", params=params, headers=self._headers(), timeout=timeout)

    def patch(self, path: str, json: dict, timeout: int = DEFAULT_TIMEOUT) -> requests.Response:
        return requests.patch(f"{self.base_url}{path}", json=json, headers=self._headers(), timeout=timeout)

    def delete(self, path: str, timeout: int = DEFAULT_TIMEOUT) -> requests.Response:
        return requests.delete(f"{self.base_url}{path}", headers=self._headers(), timeout=timeout)


@pytest.fixture(scope="session")
def admin_client() -> APIClient:
    """Admin 権限を持つ API クライアント"""
    return APIClient(api_key=ADMIN_API_KEY)


@pytest.fixture(scope="session")
def test_users(admin_client: APIClient) -> dict[str, UserInfo]:
    """
    テスト用ユーザーを作成

    Returns:
        dict with keys:
            - "user_a": 通常テスト用ユーザー
            - "user_b": 権限テスト用ユーザー（他人の記憶にアクセス試行）
    """
    users = {}

    for user_id in ["test-user-a@example.com", "test-user-b@example.com"]:
        # ユーザー作成
        response = admin_client.post("/admin/users", json={
            "id": user_id,
            "role": "member"
        })

        if response.status_code == 200:
            data = response.json()
            users[user_id.split("@")[0].replace("test-", "").replace("-", "_")] = UserInfo(
                user_id=user_id,
                api_key=data["api_key"],
                role="member"
            )
        elif response.status_code == 409:
            # 既に存在する場合は API キーを再生成
            regen_response = admin_client.post(f"/admin/users/{user_id}/regenerate-key", json={})
            if regen_response.status_code == 200:
                data = regen_response.json()
                users[user_id.split("@")[0].replace("test-", "").replace("-", "_")] = UserInfo(
                    user_id=user_id,
                    api_key=data["api_key"],
                    role="member"
                )
            else:
                pytest.fail(f"Failed to regenerate API key for {user_id}: {regen_response.text}")
        else:
            pytest.fail(f"Failed to create user {user_id}: {response.text}")

    return users


@pytest.fixture
def project_with_user_a(admin_client: APIClient, test_users: dict[str, UserInfo], unique_scope_id: str) -> str:
    """
    User A がメンバーとして登録されたプロジェクトを作成

    Returns:
        project_id (scope_id)
    """
    project_id = unique_scope_id

    # User A をプロジェクトメンバーとして追加
    response = admin_client.post(f"/projects/{project_id}/members", json={
        "user_id": test_users["user_a"].user_id,
        "role": "member"
    })
    # 既に存在する場合も OK
    assert response.status_code in [200, 409], f"Failed to add user_a to project: {response.text}"

    return project_id


@pytest.fixture
def project_with_both_users(admin_client: APIClient, test_users: dict[str, UserInfo], unique_scope_id: str) -> str:
    """
    User A と User B の両方がメンバーとして登録されたプロジェクト

    Returns:
        project_id (scope_id)
    """
    project_id = unique_scope_id

    for user_key in ["user_a", "user_b"]:
        response = admin_client.post(f"/projects/{project_id}/members", json={
            "user_id": test_users[user_key].user_id,
            "role": "member"
        })
        assert response.status_code in [200, 409], f"Failed to add {user_key} to project: {response.text}"

    return project_id


@pytest.fixture(scope="session")
def user_a_client(test_users: dict[str, UserInfo]) -> APIClient:
    """User A の API クライアント（通常テスト用）"""
    return APIClient(api_key=test_users["user_a"].api_key)


@pytest.fixture(scope="session")
def user_b_client(test_users: dict[str, UserInfo]) -> APIClient:
    """User B の API クライアント（権限テスト用 - 他人の記憶にアクセス試行）"""
    return APIClient(api_key=test_users["user_b"].api_key)


@pytest.fixture(scope="session")
def anonymous_client() -> APIClient:
    """認証なしの API クライアント（認証必須環境ではエラーになる）"""
    return APIClient(api_key=None)


@pytest.fixture
def unique_scope_id() -> str:
    """テストごとにユニークな scope_id を生成"""
    import uuid
    return f"test-{uuid.uuid4().hex[:8]}"


@pytest.fixture
def special_chars() -> list[str]:
    """
    特殊文字テスト用データ

    テスト対象:
    - 改行文字（LF, CR, CRLF）
    - 引用符（シングル、ダブル、バッククォート）
    - エスケープ文字
    - 制御文字
    - 日本語・絵文字
    - SQL/HTMLインジェクション風文字列
    """
    return [
        # 改行文字
        "line1\nline2",
        "line1\rline2",
        "line1\r\nline2",
        # 引用符
        "single'quote",
        'double"quote',
        "back`tick",
        # エスケープ文字
        "back\\slash",
        "tab\there",
        # 制御文字
        "null\x00char",
        # 日本語・絵文字
        "日本語テスト",
        "emoji test \\U0001F4DD",
        # SQL/HTMLインジェクション風
        "'; DROP TABLE memories; --",
        "<script>alert('xss')</script>",
        # 複合パターン
        "mixed\n'quote\"\tand\\slash",
    ]


@pytest.fixture
def boundary_values() -> dict:
    """
    境界値テスト用データ

    各パラメータの最小値、最大値、境界外の値を定義
    """
    return {
        "importance": {
            "min": 0.0,
            "max": 1.0,
            "valid": [0.0, 0.5, 1.0],
            "invalid": [-0.1, 1.1, -1.0, 2.0],
        },
        "limit": {
            "min": 1,
            "max": 100,
            "valid": [1, 50, 100],
            "invalid": [0, -1, 101],
        },
        "max_tokens": {
            "min": 1,
            "max": 100000,
            "valid": [1, 1000, 100000],
            "invalid": [0, -1],
        },
    }
