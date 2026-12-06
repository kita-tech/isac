"""
ISAC Memory Service 権限テスト

認証有効環境（REQUIRE_AUTH=true）で実行する権限関連のテスト

実行方法（認証ありのテスト用サービスはポート 8201。8200 は認証なし）:
    cd memory-service
    docker compose -p isac-memory-test -f docker-compose.test.yml up -d --build
    cd ..
    ISAC_TEST_URL=http://localhost:8201 pytest tests/test_permission.py -v
"""

import pytest
import requests
from conftest import BASE_URL, APIClient, UserInfo, with_headline


@pytest.fixture(autouse=True, scope="module")
def _require_auth_enabled():
    """向き先が認証なしのサービスなら飛ばす（認証なしでは全員が管理者扱いになり、拒否を確かめるテストがすべて失敗する）"""
    try:
        health = requests.get(f"{BASE_URL}/health", timeout=5).json()
    except (requests.RequestException, ValueError):
        pytest.skip(f"Memory Service（{BASE_URL}）に繋がらない")
    if not health.get("auth_required"):
        pytest.skip(f"{BASE_URL} は認証なし。ISAC_TEST_URL=http://localhost:8201 を指定して実行する")


class TestAuthRequired:
    """認証必須のテスト"""

    def test_anonymous_access_denied(self, anonymous_client: APIClient):
        """認証なしでのアクセスは拒否される"""
        response = anonymous_client.post("/store", json=with_headline({
            "content": "匿名テスト",
            "type": "work",
            "scope": "project",
            "scope_id": "anon-test"
        }))
        assert response.status_code == 401

    def test_authenticated_access_allowed(self, user_a_client: APIClient, project_with_user_a: str):
        """認証ありでのアクセスは許可される（プロジェクトメンバーとして）"""
        response = user_a_client.post("/store", json=with_headline({
            "content": "認証済みテスト",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a
        }))
        assert response.status_code == 200


class TestSupersedersPermission:
    """supersedes の権限テスト"""

    def test_can_supersede_own_memory(self, user_a_client: APIClient, project_with_user_a: str):
        """自分が作成した記憶は廃止できる"""
        # User A が記憶を作成
        old_response = user_a_client.post("/store", json=with_headline({
            "content": "User A の古い記憶",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a
        }))
        assert old_response.status_code == 200, f"Failed to create memory: {old_response.text}"
        old_id = old_response.json()["id"]

        # User A が自分の記憶を廃止
        new_response = user_a_client.post("/store", json=with_headline({
            "content": "User A の新しい記憶",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a,
            "supersedes": [old_id]
        }))
        assert new_response.status_code == 200
        data = new_response.json()
        assert old_id in data["superseded_ids"]
        assert len(data["skipped_supersedes"]) == 0

    def test_cannot_supersede_others_memory(
        self,
        user_a_client: APIClient,
        user_b_client: APIClient,
        project_with_both_users: str
    ):
        """他人が作成した記憶は廃止できない"""
        # User A が記憶を作成
        old_response = user_a_client.post("/store", json=with_headline({
            "content": "User A の記憶（他人は廃止不可）",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_both_users
        }))
        assert old_response.status_code == 200, f"Failed to create memory: {old_response.text}"
        old_id = old_response.json()["id"]

        # User B が User A の記憶を廃止しようとする
        new_response = user_b_client.post("/store", json=with_headline({
            "content": "User B の記憶",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_both_users,
            "supersedes": [old_id]
        }))
        assert new_response.status_code == 200
        data = new_response.json()

        # 廃止されず、スキップされる
        assert old_id not in data["superseded_ids"]
        assert any(
            s["id"] == old_id and s["reason"] == "permission_denied"
            for s in data["skipped_supersedes"]
        )

        # 元の記憶が廃止されていないことを確認
        memory = user_a_client.get(f"/memory/{old_id}").json()
        assert memory["deprecated"] is False

    def test_admin_can_supersede_others_memory(
        self,
        user_a_client: APIClient,
        admin_client: APIClient,
        project_with_user_a: str
    ):
        """Admin は他人の記憶も廃止できる"""
        # User A が記憶を作成
        old_response = user_a_client.post("/store", json=with_headline({
            "content": "User A の記憶（Admin は廃止可能）",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a
        }))
        assert old_response.status_code == 200, f"Failed to create memory: {old_response.text}"
        old_id = old_response.json()["id"]

        # Admin が User A の記憶を廃止
        new_response = admin_client.post("/store", json=with_headline({
            "content": "Admin の記憶",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a,
            "supersedes": [old_id]
        }))
        assert new_response.status_code == 200
        data = new_response.json()
        assert old_id in data["superseded_ids"]


class TestDeprecatePermission:
    """手動廃止 API の権限テスト"""

    def test_can_deprecate_own_memory(self, user_a_client: APIClient, project_with_user_a: str):
        """自分が作成した記憶は手動廃止できる"""
        # User A が記憶を作成
        create_response = user_a_client.post("/store", json=with_headline({
            "content": "手動廃止テスト（自分）",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a
        }))
        assert create_response.status_code == 200, f"Failed to create memory: {create_response.text}"
        memory_id = create_response.json()["id"]

        # User A が自分の記憶を廃止
        response = user_a_client.patch(
            f"/memory/{memory_id}/deprecate",
            json={"deprecated": True}
        )
        assert response.status_code == 200
        assert response.json()["deprecated"] is True

    def test_cannot_deprecate_others_memory(
        self,
        user_a_client: APIClient,
        user_b_client: APIClient,
        project_with_both_users: str
    ):
        """他人が作成した記憶は手動廃止できない"""
        # User A が記憶を作成
        create_response = user_a_client.post("/store", json=with_headline({
            "content": "手動廃止テスト（他人は不可）",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_both_users
        }))
        assert create_response.status_code == 200, f"Failed to create memory: {create_response.text}"
        memory_id = create_response.json()["id"]

        # User B が User A の記憶を廃止しようとする
        response = user_b_client.patch(
            f"/memory/{memory_id}/deprecate",
            json={"deprecated": True}
        )
        assert response.status_code == 403

    def test_admin_can_deprecate_others_memory(
        self,
        user_a_client: APIClient,
        admin_client: APIClient,
        project_with_user_a: str
    ):
        """Admin は他人の記憶も手動廃止できる"""
        # User A が記憶を作成
        create_response = user_a_client.post("/store", json=with_headline({
            "content": "手動廃止テスト（Admin は可能）",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a
        }))
        assert create_response.status_code == 200, f"Failed to create memory: {create_response.text}"
        memory_id = create_response.json()["id"]

        # Admin が User A の記憶を廃止
        response = admin_client.patch(
            f"/memory/{memory_id}/deprecate",
            json={"deprecated": True}
        )
        assert response.status_code == 200
        assert response.json()["deprecated"] is True


class TestDeletePermission:
    """削除 API の権限テスト"""

    def test_can_delete_own_memory(self, user_a_client: APIClient, project_with_user_a: str):
        """自分が作成した記憶は削除できる"""
        # User A が記憶を作成
        create_response = user_a_client.post("/store", json=with_headline({
            "content": "削除テスト（自分）",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a
        }))
        assert create_response.status_code == 200, f"Failed to create memory: {create_response.text}"
        memory_id = create_response.json()["id"]

        # User A が自分の記憶を削除
        response = user_a_client.delete(f"/memory/{memory_id}")
        assert response.status_code == 200

        # 削除後は取得できない
        get_response = user_a_client.get(f"/memory/{memory_id}")
        assert get_response.status_code == 404

    def test_cannot_delete_others_memory(
        self,
        user_a_client: APIClient,
        user_b_client: APIClient,
        project_with_both_users: str
    ):
        """他人が作成した記憶は削除できない"""
        # User A が記憶を作成
        create_response = user_a_client.post("/store", json=with_headline({
            "content": "削除テスト（他人は不可）",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_both_users
        }))
        assert create_response.status_code == 200, f"Failed to create memory: {create_response.text}"
        memory_id = create_response.json()["id"]

        # User B が User A の記憶を削除しようとする
        response = user_b_client.delete(f"/memory/{memory_id}")
        assert response.status_code == 403

        # 元の記憶がまだ存在することを確認
        get_response = user_a_client.get(f"/memory/{memory_id}")
        assert get_response.status_code == 200

    def test_admin_can_delete_others_memory(
        self,
        user_a_client: APIClient,
        admin_client: APIClient,
        project_with_user_a: str
    ):
        """Admin は他人の記憶も削除できる"""
        # User A が記憶を作成
        create_response = user_a_client.post("/store", json=with_headline({
            "content": "削除テスト（Admin は可能）",
            "type": "work",
            "scope": "project",
            "scope_id": project_with_user_a
        }))
        assert create_response.status_code == 200, f"Failed to create memory: {create_response.text}"
        memory_id = create_response.json()["id"]

        # Admin が User A の記憶を削除
        response = admin_client.delete(f"/memory/{memory_id}")
        assert response.status_code == 200


class TestMe:
    """GET /me（キーの持ち主を返す）のテスト"""

    def test_me_returns_own_user(self, user_a_client: APIClient, test_users: dict[str, UserInfo]):
        """自分のキーなら自分の情報が返り、管理者ではない"""
        response = user_a_client.get("/me")
        assert response.status_code == 200
        body = response.json()
        assert body["user_id"] == test_users["user_a"].user_id
        assert body["is_admin"] is False
        assert body["is_shared_admin_key"] is False

    def test_me_with_shared_admin_key(self, admin_client: APIClient):
        """共有の管理者キーは is_shared_admin_key が True"""
        body = admin_client.get("/me").json()
        assert body["is_admin"] is True
        assert body["is_shared_admin_key"] is True

    def test_me_requires_auth(self, anonymous_client: APIClient):
        """キーなしは 401"""
        assert anonymous_client.get("/me").status_code == 401


class TestUserAdmin:
    """PATCH・DELETE /admin/users/{user_id}（利用者の編集・削除）のテスト"""

    def _make_user(self, admin_client: APIClient, unique_scope_id: str) -> str:
        """使い捨ての利用者を作って ID を返す"""
        user_id = f"tmp-{unique_scope_id}"[:48].lower() + "@example.com"
        response = admin_client.post("/admin/users", json={"id": user_id, "role": "member"})
        assert response.status_code == 200, response.text
        return user_id

    def test_member_cannot_patch_or_delete(self, user_a_client: APIClient, user_b_client: APIClient, test_users: dict[str, UserInfo]):
        """member は PATCH・DELETE とも 403"""
        target = test_users["user_b"].user_id
        assert user_a_client.patch(f"/admin/users/{target}", json={"role": "viewer"}).status_code == 403
        assert user_a_client.delete(f"/admin/users/{target}").status_code == 403
        assert user_b_client.get("/me").json()["role"] == "member"

    def test_admin_can_patch_and_delete(self, admin_client: APIClient, unique_scope_id: str):
        """管理者は利用者の role・team_id を変え、削除できる。削除後のキーは使えない"""
        user_id = self._make_user(admin_client, unique_scope_id)
        patched = admin_client.patch(f"/admin/users/{user_id}", json={"role": "viewer", "team_id": "t-perm"})
        assert patched.status_code == 200, patched.text
        assert patched.json()["user"]["role"] == "viewer"
        assert patched.json()["user"]["team_id"] == "t-perm"
        assert admin_client.patch(f"/admin/users/{user_id}", json={}).status_code == 422
        deleted = admin_client.delete(f"/admin/users/{user_id}")
        assert deleted.status_code == 200, deleted.text
        assert deleted.json()["user_id"] == user_id
        assert admin_client.delete(f"/admin/users/{user_id}").status_code == 404
        assert admin_client.patch(f"/admin/users/{user_id}", json={"role": "member"}).status_code == 404

    def test_anonymous_gets_401(self, anonymous_client: APIClient, test_users: dict[str, UserInfo]):
        """キーなしは 401"""
        target = test_users["user_a"].user_id
        assert anonymous_client.patch(f"/admin/users/{target}", json={"role": "viewer"}).status_code == 401
        assert anonymous_client.delete(f"/admin/users/{target}").status_code == 401


class TestRemoveMember:
    """DELETE /projects/{project_id}/members/{user_id}（メンバーから外す）のテスト"""

    def test_member_cannot_remove(self, admin_client: APIClient, user_a_client: APIClient, test_users: dict[str, UserInfo], project_with_both_users: str):
        """プロジェクトの member は外せず 403。メンバーのまま"""
        target = test_users["user_b"].user_id
        assert user_a_client.delete(f"/projects/{project_with_both_users}/members/{target}").status_code == 403
        members = admin_client.get(f"/projects/{project_with_both_users}/members").json()["members"]
        assert target in [m["user_id"] for m in members]

    def test_admin_can_remove_and_twice_is_404(self, admin_client: APIClient, user_b_client: APIClient, test_users: dict[str, UserInfo], project_with_both_users: str):
        """管理者は外せる。外された人は記憶を読めず、もう一度外すと 404"""
        target = test_users["user_b"].user_id
        response = admin_client.delete(f"/projects/{project_with_both_users}/members/{target}")
        assert response.status_code == 200, response.text
        assert response.json() == {"message": "Member removed", "project_id": project_with_both_users, "user_id": target}
        assert project_with_both_users not in [p["project_id"] for p in user_b_client.get("/me").json()["projects"]]
        assert admin_client.delete(f"/projects/{project_with_both_users}/members/{target}").status_code == 404

    def test_anonymous_gets_401(self, anonymous_client: APIClient, test_users: dict[str, UserInfo], project_with_user_a: str):
        """キーなしは 401"""
        target = test_users["user_a"].user_id
        assert anonymous_client.delete(f"/projects/{project_with_user_a}/members/{target}").status_code == 401


class TestImportAsNew:
    """POST /projects/{project_id}/import（新しい記憶として取り込む）の権限テスト"""

    def test_member_and_project_admin_get_403(self, admin_client: APIClient, user_a_client: APIClient, test_users: dict[str, UserInfo], project_with_user_a: str):
        """プロジェクトの member も admin も 403。全体の管理者は 200"""
        body = {"memories": []}
        assert user_a_client.post(f"/projects/{project_with_user_a}/import", json=body).status_code == 403
        # プロジェクトの admin にしても、取り込みは全体の管理者だけ
        admin_client.delete(f"/projects/{project_with_user_a}/members/{test_users['user_a'].user_id}")
        admin_client.post(f"/projects/{project_with_user_a}/members", json={"user_id": test_users["user_a"].user_id, "role": "admin"})
        assert user_a_client.post(f"/projects/{project_with_user_a}/import", json=body).status_code == 403
        response = admin_client.post(f"/projects/{project_with_user_a}/import", json=body)
        assert response.status_code == 200, response.text
        assert response.json()["imported"] == 0

    def test_anonymous_gets_401(self, anonymous_client: APIClient, project_with_user_a: str):
        """キーなしは 401"""
        assert anonymous_client.post(f"/projects/{project_with_user_a}/import", json={"memories": []}).status_code == 401

    def test_duplicates_and_audit_are_same_on_both(self, admin_client: APIClient, unique_scope_id: str):
        """重複の確認（書く文の中で確かめる）・id の無い項目・塊ごとの監査ログが、Docker 版と Cloudflare 版で同じに動く"""
        target = f"{unique_scope_id}-to"
        base = {"scope": "project", "scope_id": unique_scope_id, "type": "work", "content": "取り込む記憶"}
        items = [{**base, "id": f"{unique_scope_id}-a"}, {**base, "id": f"{unique_scope_id}-a"}, {**base}, {**base, "id": f"{unique_scope_id}-b"}]
        first = admin_client.post(f"/projects/{target}/import", json={"memories": items})
        assert first.status_code == 200, first.text
        body = first.json()
        assert [body["imported"], body["skipped_duplicate"], body["skipped_invalid"]] == [2, 1, 1]
        second = admin_client.post(f"/projects/{target}/import", json={"memories": items}).json()
        assert [second["imported"], second["skipped_duplicate"], second["skipped_invalid"]] == [0, 3, 1]
        logs = admin_client.get("/admin/audit-logs", params={"action": "import_memories_as_new", "limit": 100}).json()["logs"]
        mine = sorted((log["details"] for log in logs if log["resource_id"] == target), key=lambda d: -d["imported"])
        assert [(d["imported"], d["skipped_duplicate"]) for d in mine] == [(2, 1), (0, 3)]


class TestListMemories:
    """GET /memories（記憶の一覧）の権限テスト"""

    def test_user_cannot_see_others_project_memories(self, admin_client: APIClient, user_a_client: APIClient, user_b_client: APIClient, project_with_user_a: str):
        """メンバーでないプロジェクトの記憶は一覧に出ず、メンバーには出る。タグの絞り込みも同じ"""
        stored = admin_client.post("/store", json=with_headline({
            "content": "一覧の権限テスト", "type": "work", "scope": "project", "scope_id": project_with_user_a,
            "category": "other", "tags": ["perm-list"],
        }))
        assert stored.status_code == 200, stored.text
        memory_id = stored.json()["id"]
        for qs in (f"?scope_id={project_with_user_a}", f"?scope_id={project_with_user_a}&tag=perm-list"):
            seen = user_a_client.get(f"/memories{qs}")
            assert seen.status_code == 200, seen.text
            assert memory_id in [m["id"] for m in seen.json()["memories"]]
            hidden = user_b_client.get(f"/memories{qs}")
            assert hidden.status_code == 200, hidden.text
            assert hidden.json()["memories"] == [] and hidden.json()["total"] == 0

    def test_anonymous_gets_401(self, anonymous_client: APIClient):
        """キーなしは 401"""
        assert anonymous_client.get("/memories").status_code == 401
