"""
scripts/export-for-d1.py（Docker 版のデータベースから、Cloudflare D1 に入れる SQL を作る）のテスト。

Memory Service は不要（sqlite3 の一時ファイルで確かめる）。実行: pytest tests/test_export_for_d1.py
"""

import importlib.util
import sqlite3
import stat
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS = ROOT / "memory-service" / "migrations"


@pytest.fixture
def E():
    spec = importlib.util.spec_from_file_location("export_for_d1", ROOT / "scripts" / "export-for-d1.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def new_db(path: Path) -> sqlite3.Connection:
    """マイグレーションのファイルから、いまのスキーマの DB を作る"""
    conn = sqlite3.connect(path)
    for f in sorted(MIGRATIONS.glob("*.sql")):
        conn.executescript(f.read_text(encoding="utf-8"))
    conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT)")
    conn.execute("INSERT INTO schema_migrations VALUES ('0001_initial.sql', 'x')")
    return conn


def add_memory(conn: sqlite3.Connection, mid: str, content: str, **extra) -> None:
    cols = {"id": mid, "scope": "project", "scope_id": "p", "type": "work", "content": content, "created_at": "2026-01-01T00:00:00.000000",
            "content_norm": content.lower(), "tags_norm": "", "tokens": 3, **extra}
    conn.execute(f"INSERT INTO memories ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})", list(cols.values()))


def load(sql_file: Path, target: Path) -> sqlite3.Connection:
    """書き出した SQL を、マイグレーションだけを当てた空の DB（D1 の代わり）に入れる"""
    conn = sqlite3.connect(target)
    for f in sorted(MIGRATIONS.glob("*.sql")):
        conn.executescript(f.read_text(encoding="utf-8"))
    conn.executescript(sql_file.read_text(encoding="utf-8"))
    return conn


def test_roundtrip_keeps_every_value(E, tmp_path):
    """特殊文字・改行・NULL・数値を含む行が、入れ直しても同じ値になる。Docker 版のマイグレーションの記録は入れない"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "a", "it's \"quoted\"\n2 行目; INSERT INTO x -- コメント", importance=0.25, memory_key="k1", deprecated=1, metadata='{"n": 1}')
    add_memory(conn, "b", "", tags="[]")                                # 空文字（境界）
    add_memory(conn, "c", "絵文字 🎉 と\tタブ")
    conn.execute("INSERT INTO users (id, api_key_hash, role, created_at) VALUES ('alice', 'hash', 'member', 'x')")
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 0
    assert stat.S_IMODE(out.stat().st_mode) == 0o600
    text = out.read_text(encoding="utf-8")
    assert "schema_migrations" not in text and "CREATE TABLE" not in text
    restored = load(out, tmp_path / "dst.db")
    for table in ("memories", "users"):
        assert restored.execute(f"SELECT * FROM {table} ORDER BY id").fetchall() == conn.execute(f"SELECT * FROM {table} ORDER BY id").fetchall()


def test_column_order_differs_from_target(E, tmp_path):
    """列の並びが D1 のスキーマと違う古い DB でも、値が正しい列に入る（列名なしの INSERT だと別の列に入る）"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    # 列を作り直して並びを変える: content と created_at を入れ替えた表にする
    cols = [r[1] for r in conn.execute("PRAGMA table_info(memories)")]
    i, j = cols.index("content"), cols.index("created_at")
    cols[i], cols[j] = cols[j], cols[i]
    conn.execute(f"CREATE TABLE m2 ({', '.join(c + (' TEXT PRIMARY KEY' if c == 'id' else '') for c in cols)})")
    conn.execute("DROP TABLE memories")
    conn.execute("ALTER TABLE m2 RENAME TO memories")
    add_memory(conn, "a", "本文です")
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 0
    restored = load(out, tmp_path / "dst.db")
    assert restored.execute("SELECT content, created_at FROM memories").fetchall() == [("本文です", "2026-01-01T00:00:00.000000")]


def test_refuses_underived_memories(E, tmp_path, capsys):
    """検索用の列が埋まっていない記憶があれば、書き出さない（D1 では起動時の埋め直しが無い）"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "a", "まだ", content_norm=None)
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 1
    assert not out.exists() and "検索用の列" in capsys.readouterr().err


def test_refuses_pre_v3_database(E, tmp_path, capsys):
    """検索用の列そのものが無い（v3.0.0 より前の）DB は断る"""
    src = tmp_path / "old.db"
    conn = sqlite3.connect(src)
    conn.execute("CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT)")
    conn.execute("INSERT INTO memories VALUES ('a', 'x')")
    conn.commit()
    assert E.main([str(src), str(tmp_path / "out.sql")]) == 1
    assert "すべて" in capsys.readouterr().err


def test_statement_size_limit_boundary(E, tmp_path, monkeypatch, capsys):
    """文の大きさが上限ちょうどなら通り、1 バイト超えたら断って何も書き出さない"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "a", "あ" * 200)
    conn.commit()
    size = max(len(s.encode("utf-8")) for s in E.statements(sqlite3.connect(src)))
    out = tmp_path / "out.sql"
    monkeypatch.setattr(E, "MAX_STATEMENT_BYTES", size)
    assert E.main([str(src), str(out)]) == 0
    out.unlink()
    monkeypatch.setattr(E, "MAX_STATEMENT_BYTES", size - 1)
    assert E.main([str(src), str(out)]) == 1
    assert not out.exists() and "上限" in capsys.readouterr().err


def _db_with_statement_of(E, path: Path, size: int) -> None:
    """memories の 1 行の INSERT 文が、ちょうど size バイトになる DB を作る（本文の長さで合わせる）"""
    conn = new_db(path)
    add_memory(conn, "a", "", content_norm="")
    conn.commit()
    base = max(len(s.encode("utf-8")) for s in E.statements(conn))
    conn.execute("UPDATE memories SET content = ? WHERE id = 'a'", ("x" * (size - base),))
    conn.commit()
    assert max(len(s.encode("utf-8")) for s in E.statements(conn)) == size
    conn.close()


def test_default_limit_is_what_d1_accepts(E, tmp_path, capsys):
    """既定の上限は D1 が実際に受け付ける大きさ: 99,999 バイトの文は通り、100,000 バイトの文は断る。

    D1（wrangler 4.170.0 の d1 execute --local --file）は 100,000 バイトちょうどの文を SQLITE_TOOBIG で断り、取り込み全体を止める
    （2026-12-04 に実行して確認）。以前は 100,000 バイトを通していて、書き出せたのに取り込めない文ができた。
    """
    assert E.MAX_STATEMENT_BYTES == 99_999
    out = tmp_path / "out.sql"
    _db_with_statement_of(E, tmp_path / "fit.db", 99_999)
    assert E.main([str(tmp_path / "fit.db"), str(out)]) == 0
    assert "最長 99999 バイト" in capsys.readouterr().out
    out.unlink()
    _db_with_statement_of(E, tmp_path / "over.db", 100_000)
    assert E.main([str(tmp_path / "over.db"), str(out)]) == 1
    assert not out.exists() and "100000 バイト" in capsys.readouterr().err


def test_too_long_statement_names_the_row(E, tmp_path, monkeypatch, capsys):
    """上限を超えた文は、どの表のどの行かを出す（文の先頭は列名の並びで、どの記憶か分からないため）。

    書き換える前の版（memory_revisions）が長いときも、その記憶の ID が分かる。上限内の行は出さない。
    """
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "short-1", "短い")
    add_memory(conn, "long-'1", "長" * 400)                              # ID に引用符（特殊文字）
    add_memory(conn, "patched", "今は短い")
    conn.execute("INSERT INTO memory_revisions (memory_id, revision, content, changed_at) VALUES ('patched', 1, ?, 'x')", ("前" * 400,))
    conn.commit()
    monkeypatch.setattr(E, "MAX_STATEMENT_BYTES", 1000)
    assert E.main([str(src), str(tmp_path / "out.sql")]) == 1
    err = capsys.readouterr().err
    assert "2 個ある" in err
    assert "memories id='long-''1'" in err and "memory_revisions memory_id='patched' revision=1" in err
    assert "short-1" not in err and "memories id='patched'" not in err


def test_label_without_primary_key_uses_first_column_and_truncates(E, tmp_path):
    """主キーの無い表は最初の列で示し、長い値は 60 文字で切って「…」を付ける（本文がそのまま出ない）"""
    conn = sqlite3.connect(tmp_path / "x.db")
    conn.execute("CREATE TABLE nopk (body TEXT, n INTEGER)")
    conn.execute("INSERT INTO nopk VALUES (?, 1)", ("長" * 100,))
    conn.execute("INSERT INTO nopk VALUES ('短い', 2)")
    labels = [label for label, _ in E.labelled_statements(conn)]
    assert labels == ["nopk body='" + "長" * 59 + "…", "nopk body='短い'"]


def test_nul_is_removed_and_reported(E, tmp_path, capsys):
    """NUL 文字は除いて書き出し、どの行かを知らせる。NUL より後ろの文字は失われない（quote() は NUL の所で切る）。

    本文・検索用の写し・書き換える前の版・メタデータ・後継の ID のどこにあっても除き、NUL の無い行は知らせない。元の DB は変えない。
    """
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "nul-1", "前\x00後 it's\x00", content_norm="前\x00後 it's\x00", metadata='{"k": "v\x00"}', superseded_by="clean\x00")
    add_memory(conn, "clean", "NUL なし\x01")                             # ほかの制御文字はそのまま
    conn.execute("INSERT INTO memory_revisions (memory_id, revision, content, changed_at) VALUES ('clean', 1, ?, 'x')", ("\x00先頭と末尾\x00",))
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 0
    printed = capsys.readouterr().out
    assert "2 行から除いて" in printed and "memories id='nul-1'（rowid=1）" in printed
    assert "memory_revisions memory_id='clean' revision=1（rowid=" in printed
    assert "memories id='clean'" not in printed
    assert "\x00" not in out.read_text(encoding="utf-8")
    restored = load(out, tmp_path / "dst.db")
    assert restored.execute("SELECT content, content_norm, metadata, superseded_by FROM memories WHERE id = 'nul-1'").fetchone() == (
        "前後 it's", "前後 it's", '{"k": "v"}', "clean")
    assert restored.execute("SELECT content FROM memories WHERE id = 'clean'").fetchone() == ("NUL なし\x01",)
    assert restored.execute("SELECT content FROM memory_revisions").fetchone() == ("先頭と末尾",)
    assert conn.execute("SELECT content FROM memories WHERE id = 'nul-1'").fetchone() == ("前\x00後 it's\x00",)


def test_no_nul_prints_no_notice(E, tmp_path, capsys):
    """NUL が無ければ、注意は出さない"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "a", "本文")
    conn.commit()
    assert E.main([str(src), str(tmp_path / "out.sql")]) == 0
    assert "注意" not in capsys.readouterr().out


def test_nul_removal_that_duplicates_primary_key_is_refused(E, tmp_path, capsys):
    """NUL を除くと主キーが重なるなら、書き出さずに知らせる（そのまま入れると D1 が取り込み全体を断る）。元の行は rowid で探せる"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "same", "1 つめ")
    add_memory(conn, "sa\x00me", "2 つめ")
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 1
    err = capsys.readouterr().err
    assert not out.exists() and "重なって D1 に入らない" in err and "UNIQUE constraint failed: memories.id" in err
    assert "memories id='same'（rowid=2）" in err


def test_nul_removal_that_duplicates_unique_index_is_refused(E, tmp_path, capsys):
    """主キーは別でも、NUL を除くと一意の索引（同じスコープ・同じ key の有効な記憶）が重なるなら断る。廃止済みなら重ならないので通る"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "a", "1 つめ", memory_key="k")
    add_memory(conn, "b", "2 つめ", memory_key="k\x00")
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 1
    err = capsys.readouterr().err
    assert not out.exists() and "UNIQUE constraint failed" in err and "memories id='b'（rowid=2）" in err
    conn.execute("UPDATE memories SET deprecated = 1 WHERE id = 'a'")
    conn.commit()
    assert E.main([str(src), str(out)]) == 0
    assert load(out, tmp_path / "dst.db").execute("SELECT id, memory_key FROM memories ORDER BY id").fetchall() == [("a", "k"), ("b", "k")]


def test_null_primary_keys_do_not_block_nul_removal(E, tmp_path):
    """主キーが NULL の行が複数ある表（SQLite では入る）があっても、NUL を除く書き出しを誤って断らない"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "a", "NUL\x00あり")
    conn.execute("CREATE TABLE odd (k TEXT PRIMARY KEY, n INTEGER)")
    conn.executemany("INSERT INTO odd VALUES (NULL, ?)", [(1,), (2,)])
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 0
    assert out.read_text(encoding="utf-8").count('INSERT INTO "odd"') == 2


def test_json_escaped_nul_is_left_as_is(E, tmp_path, capsys):
    """JSON の列の中にエスケープ（\\u0000）で書かれた NUL は、そのまま書き出す（生の NUL ではないので、除いた行としても知らせない）"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "a", "本文", metadata='{"k": "v\\u0000"}')
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 0
    assert "注意" not in capsys.readouterr().out
    assert load(out, tmp_path / "dst.db").execute("SELECT metadata FROM memories").fetchone() == ('{"k": "v\\u0000"}',)


def test_path_with_uri_special_characters(E, tmp_path):
    """パスに # ? % があっても、その名前のファイルを開く（URI の区切りとして読まない）"""
    src = tmp_path / "move#1?x%20.db"
    conn = new_db(src)
    add_memory(conn, "a", "本文")
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 0
    assert "'本文'" in out.read_text(encoding="utf-8")


def test_bad_arguments_and_missing_file(E, tmp_path, capsys):
    assert E.main([]) == 1
    assert E.main([str(tmp_path / "none.db"), str(tmp_path / "out.sql")]) == 1
    assert "データベースが無い" in capsys.readouterr().err


def test_usage_records_are_not_exported(E, tmp_path):
    """記憶の使われ方の記録（捨ててよい）は移さない"""
    src = tmp_path / "src.db"
    conn = new_db(src)
    add_memory(conn, "a", "本文")
    conn.execute("INSERT INTO usage_turns (user_id, session_id, turn, project_id, status, shown_at, received_at) VALUES ('u', 's', 'aaaa0001', 'p', 'reported', 'x', 'x')")
    conn.execute("INSERT INTO usage_items (user_id, session_id, turn, memory_id) VALUES ('u', 's', 'aaaa0001', 'a')")
    conn.execute("INSERT INTO usage_reads (turn, user_id, memory_id, read_at) VALUES ('aaaa0001', 'u', 'a', 'x')")
    conn.execute("INSERT INTO usage_scene_counts (project_id, memory_id, scene, day, shown, read, used) VALUES ('p', 'a', 'design', '2026-12-11', 1, 1, 1)")
    conn.commit()
    out = tmp_path / "out.sql"
    assert E.main([str(src), str(out)]) == 0
    text = out.read_text(encoding="utf-8")
    assert "usage_" not in text and "本文" in text
