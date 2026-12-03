"""
ISAC Memory Service - Cloud Edition
マルチテナント対応の長期記憶サービス
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import sqlite3
import time
from collections import defaultdict
from datetime import datetime, timedelta
from enum import Enum
from functools import lru_cache, wraps
from pathlib import Path
from typing import Optional
from contextlib import contextmanager

from fastapi import FastAPI, Query, HTTPException, Depends, Header, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel, Field
import tiktoken

import migrations
import text_match

# 照合にかける候補の上限（応答時間の歯止め。on-prompt フックは 5 秒で打ち切るため）。
# 記憶は数千件規模で、上限内ならすべて照合しても数十ミリ秒で済む。
SEARCH_MAX_CANDIDATES = 5000
CONTEXT_MAX_CANDIDATES = 2000
# 候補がこの割合（既定 8 割）を超えたら、ログと /health で知らせる（上限で黙って見落とすのを防ぐ。todo [運用9]）
CANDIDATE_WARN_RATIO = float(os.environ.get("CANDIDATE_WARN_RATIO", "0.8"))
# 同じ種類の警告をログに出す間隔（秒）。/health には毎回の最新を載せる
CANDIDATE_LOG_INTERVAL_SECONDS = 3600
logger = logging.getLogger("isac-memory")
# 種類（search / context:global など）ごとの、上限に近づいた最新の記録。/health で返す（プロジェクト名は載せない）
_candidate_pressure: dict[str, dict] = {}
_candidate_logged_at: dict[str, float] = {}


def note_candidates(kind: str, count: int, cap: int, detail: str = "") -> None:
    """照合にかけた候補の数が上限に近ければ記録し、ログに警告を出す（同じ種類は 1 時間に 1 回）。

    上限ちょうど（count >= cap）なら、それより古い・重要度の低い記憶は照合されていない（取りこぼしがある）。
    detail（プロジェクト ID など）はログにだけ出し、認証なしで読める /health には載せない。
    """
    if cap <= 0 or count < cap * CANDIDATE_WARN_RATIO:
        return
    reached = count >= cap
    _candidate_pressure[kind] = {"count": count, "cap": cap, "reached": reached,
                                 "at": datetime.utcnow().isoformat(timespec="seconds")}
    now = time.time()
    if now - _candidate_logged_at.get(kind, 0.0) >= CANDIDATE_LOG_INTERVAL_SECONDS:
        _candidate_logged_at[kind] = now
        logger.warning("照合の候補が上限に%s: %s %d/%d%s", "達した（これより古い・重要度の低い記憶は照合されていない）" if reached else "近い",
                       kind, count, cap, f" ({detail})" if detail else "")


# /context で category を指定したとき、そのカテゴリの記憶に足すスコア（従来の +5 相当の扱い）
CONTEXT_CATEGORY_BONUS = 5.0
# POST /context のクエリの上限（プロンプト全文を受け取るため長めにする）
CONTEXT_MAX_QUERY_LENGTH = 20000

# ============================================================
# アプリケーション設定
# ============================================================

_START_TIME = time.time()

app = FastAPI(
    title="ISAC Memory Service",
    description="マルチテナント対応の長期記憶サービス（タグ・カテゴリ対応）",
    version="2.1.0"
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("CORS_ORIGINS", "*").split(","),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

security = HTTPBearer(auto_error=False)

# 設定
DATABASE_PATH = os.getenv("DATABASE_PATH", "/data/memory.db")
ADMIN_API_KEY = os.getenv("ADMIN_API_KEY", "")  # 管理者キー
REQUIRE_AUTH = os.getenv("REQUIRE_AUTH", "false").lower() == "true"
RATE_LIMIT_REQUESTS = int(os.getenv("RATE_LIMIT_REQUESTS", "100"))
RATE_LIMIT_WINDOW = int(os.getenv("RATE_LIMIT_WINDOW", "60"))  # seconds

# 決定（decision）と知見（knowledge）には期限を付けない。以前は保存から 365 日で期限切れになり、/cleanup で物理削除されていた。
# 代わりに、保存から REVIEW_AFTER_DAYS 日たったら「要確認」の印を付ける（docs/DESIGN_auto_summary.md §5）。
DEFAULT_TTL_DAYS = {"work": 30}
REVIEW_AFTER_DAYS = 365
AGED_REVIEW_REASON = "保存から1年が経過した（まだ有効か確認する）"
# 「要確認」の印の値と、フィードバックの判定
REVIEW_FLAG_NEEDS_REVIEW = "needs_review"
# 1 年たった記憶への印付けは起動時に加えて、/context の呼び出しのついでに 1 時間に 1 回まで行う（常駐のジョブを持たないため）
AGED_CHECK_INTERVAL_SECONDS = 3600
_last_aged_check = 0.0
# todo は未完了（pending）の間は期限を付けず、完了（done）にした時点から数える。
# 以前は保存から 30 日で期限切れになり、未完了の todo が一覧から黙って消えていた。
TODO_DONE_TTL_DAYS = 30


def default_expires_at(memory_type: str, metadata: Optional[dict] = None) -> Optional[str]:
    """expires_at が指定されなかったときの有効期限。未完了の todo は None（期限なし）。"""
    if memory_type == "todo":
        if (metadata or {}).get("status", "pending") == "done":
            return (datetime.utcnow() + timedelta(days=TODO_DONE_TTL_DAYS)).isoformat()
        return None
    if memory_type in ("decision", "knowledge"):
        return None
    ttl_days = DEFAULT_TTL_DAYS.get(memory_type, 30)
    return (datetime.utcnow() + timedelta(days=ttl_days)).isoformat()
MAX_CONTENT_LENGTH = 65536  # コンテンツの最大文字数

# トークンカウンター
try:
    ENCODER = tiktoken.get_encoding("cl100k_base")
except Exception:
    ENCODER = None


# ============================================================
# Enums & Models
# ============================================================

class MemoryScope(str, Enum):
    GLOBAL = "global"      # 全体共有
    TEAM = "team"          # チーム共有
    PROJECT = "project"    # プロジェクト固有


class MemoryType(str, Enum):
    DECISION = "decision"  # 重要決定
    WORK = "work"          # 作業履歴
    KNOWLEDGE = "knowledge"  # 一般知識
    TODO = "todo"          # 個人タスク（翌日持ち越し用）


# type別メタデータスキーマ（明文化＋検証に使用）
#   required: 保存時に欠落していると警告を返す（todo の owner は認証principalから自動補完を試みる）
#   defaults: 欠落時に補完するデフォルト値
#   enum: 値が限定されるキー（不正値は422エラー）
# 詳細は docs/MEMORY_SERVICE.md「type別メタデータスキーマ」を参照。
# PATCH /memory/{id} で更新できる metadata のキー（todo の状態管理に使うものだけ）。
# owner などの保護フィールドや未知のキーは反映せず、応答の ignored_fields と warnings で知らせる
PATCH_METADATA_KEYS = frozenset({"status", "completed_at", "priority", "due_date"})

TYPE_METADATA_SCHEMA: dict[str, dict] = {
    "todo": {
        "required": ["owner", "status"],
        "defaults": {"status": "pending"},
        "enum": {"status": ["pending", "done"]},
    },
}


class MemoryCategory(str, Enum):
    BACKEND = "backend"        # サーバーサイド
    FRONTEND = "frontend"      # クライアントサイド
    INFRA = "infra"            # インフラ・DevOps
    SECURITY = "security"      # セキュリティ
    DATABASE = "database"      # データベース
    API = "api"                # API設計
    UI = "ui"                  # UI/UX
    TEST = "test"              # テスト
    DOCS = "docs"              # ドキュメント
    ARCHITECTURE = "architecture"  # アーキテクチャ
    GITHUB = "github"          # GitHub運用（Issue、PR、ラベル等）
    TOOLING = "tooling"        # 開発の道具（Claude Code・シェル・git・エディタ・ISAC の使い方）
    PROCESS = "process"        # 開発の進め方（レビューの手順・チームのルール・作業の流れ）
    OPERATIONS = "operations"  # 本番の運用（監視・アラーム・障害・キャパシティ）
    OTHER = "other"            # その他


# カテゴリ一覧（APIレスポンス用）
CATEGORIES = [c.value for c in MemoryCategory]


class UserRole(str, Enum):
    ADMIN = "admin"
    MEMBER = "member"
    VIEWER = "viewer"


class MemoryEntry(BaseModel):
    content: str
    type: MemoryType = MemoryType.WORK
    scope: MemoryScope = MemoryScope.PROJECT
    scope_id: Optional[str] = None  # team_id or project_id
    importance: float = Field(default=0.5, ge=0.0, le=1.0)
    summary: Optional[str] = None
    metadata: dict = Field(default_factory=dict)
    category: Optional[MemoryCategory] = None  # カテゴリ（任意）
    tags: list[str] = Field(default_factory=list)  # タグ（複数可）
    supersedes: list[str] = Field(default_factory=list)  # 廃止対象の記憶IDリスト
    expires_at: Optional[str] = None  # 有効期限（ISO 8601形式、未指定時は自動TTL計算）
    # 出どころ（docs/DESIGN_memory_api_v2.md）。source と session_id は保存時にだけ指定でき、後から変えられない
    source: Optional[str] = Field(None, max_length=64, pattern=r"^[a-z0-9:_\-]+$",
                                  description="何が書いたか（hook:post-edit / skill:isac-todo / auto-summary / manual / import など）")
    session_id: Optional[str] = Field(None, max_length=128, description="書いた Claude Code のセッションの ID")
    source_ref: Optional[str] = Field(None, max_length=500, description="根拠の場所（会話の記録の位置、PR、コミットなど）")
    provisional: bool = Field(False, description="暫定の記憶か（自動要約がセッションの途中で書いたもの。/context には既定で入らない）")
    key: Optional[str] = Field(None, min_length=1, max_length=200,
                               description="呼び出し側が決める識別子。scope + scope_id + key が同じ有効な記憶があれば、新しく作らずに上書きする")


class MemoryResponse(BaseModel):
    id: str
    scope: MemoryScope
    scope_id: Optional[str]
    type: MemoryType
    content: str
    summary: Optional[str]
    importance: float
    metadata: dict
    category: Optional[str]
    tags: list[str]
    created_by: Optional[str]
    created_at: str
    tokens: int
    expires_at: Optional[str] = None
    deprecated: bool = False
    superseded_by: Optional[str] = None
    source: Optional[str] = None
    session_id: Optional[str] = None
    source_ref: Optional[str] = None
    provisional: bool = False
    revision: int = 1
    key: Optional[str] = None
    # /context の debug=true のときだけ入る（クエリとの一致のスコアと、効いた検索語）
    score: Optional[float] = None
    matched_terms: Optional[list[str]] = None
    review_flag: Optional[str] = None      # needs_review なら「要確認」（/context で理由を添えて表示する）
    review_reason: Optional[str] = None
    review_flagged_at: Optional[str] = None
    summary_source: Optional[str] = None   # writer（書き手が書いた要約）/ auto（1 行目から機械的に作った要約）/ None（以前の記憶）
    # /context で予算に合わせて本文を短くしたとき、その方法: summary（書き手の要約に置き換えた）/ truncated（先頭から切り詰めた）。全文は GET /memory/{id}
    abridged: Optional[str] = None


class ContextResponse(BaseModel):
    global_knowledge: list[MemoryResponse]
    team_knowledge: list[MemoryResponse]
    project_decisions: list[MemoryResponse]
    project_recent: list[MemoryResponse]
    my_todos: list[MemoryResponse] = Field(default_factory=list)   # owner を渡したときの、自分の未完了の todo（クエリに一致したもの）
    total_tokens: int


class StoreResponse(BaseModel):
    id: str
    tokens: int
    scope: MemoryScope
    scope_id: Optional[str]
    category: Optional[str]
    tags: list[str]
    message: str
    superseded_ids: list[str] = Field(default_factory=list)  # 廃止された記憶のIDリスト
    skipped_supersedes: list[dict] = Field(default_factory=list)  # スキップされた廃止対象（理由付き）
    warnings: list[str] = Field(default_factory=list)  # 非致命的な警告（owner未指定など）
    created: bool = True   # false なら key が同じ既存の記憶を上書きした
    revision: int = 1


class TeamCreate(BaseModel):
    id: str
    name: str


class UserCreate(BaseModel):
    id: str
    team_id: Optional[str] = None
    role: UserRole = UserRole.MEMBER


class ProjectMemberAdd(BaseModel):
    user_id: str
    role: UserRole = UserRole.MEMBER


class MemoryUpdate(BaseModel):
    """記憶の更新リクエスト

    Note: scope/scope_id/type は変更不可（履歴保持のため）。
    スコープ昇格（例: project→global）は supersedes 付きで新規作成し旧記憶を廃止する。
    """
    content: Optional[str] = Field(None, description="新しいコンテンツ")
    category: Optional[MemoryCategory] = Field(None, description="新しいカテゴリ")
    tags: Optional[list[str]] = Field(None, description="新しいタグ（上書き）")
    add_tags: Optional[list[str]] = Field(None, description="追加するタグ")
    remove_tags: Optional[list[str]] = Field(None, description="削除するタグ")
    importance: Optional[float] = Field(None, ge=0.0, le=1.0, description="新しい重要度")
    summary: Optional[str] = Field(None, description="新しい要約")
    metadata: Optional[dict] = Field(None, description=(
        "メタデータの更新（既存とマージ）。更新できるのは status / completed_at / priority / due_date だけ。"
        "それ以外（owner や未知のキー）は反映せず、応答の ignored_fields と warnings で知らせる。todo の status は pending / done のどちらか"))
    provisional: Optional[bool] = Field(None, description="暫定かどうか（false で確定させる）")
    source_ref: Optional[str] = Field(None, max_length=500, description="根拠の場所")
    review_flag: Optional[str] = Field(None, pattern="^needs_review$",
                                       description="「要確認」の印。null を送ると外す（確認して問題なかったとき）")
    review_reason: Optional[str] = Field(None, max_length=200, description="印を付ける理由")


# ============================================================
# ユーティリティ
# ============================================================

def count_tokens(text: str) -> int:
    """トークン数をカウント"""
    if ENCODER:
        return len(ENCODER.encode(text))
    return len(text) // 4


def validate_content_not_empty(content: str) -> None:
    """コンテンツが空でないことをチェック。空の場合は HTTPException を送出。"""
    if not content or not content.strip():
        raise HTTPException(
            status_code=422,
            detail="コンテンツは空にできません"
        )


def validate_content_length(content: str) -> None:
    """コンテンツの文字数制限をチェック。超過時は HTTPException を送出。"""
    if len(content) > MAX_CONTENT_LENGTH:
        raise HTTPException(
            status_code=422,
            detail={
                "message": f"コンテンツが上限を超えています（{MAX_CONTENT_LENGTH:,}文字以内にしてください）",
                "current_length": len(content),
                "max_length": MAX_CONTENT_LENGTH,
                "hint": "内容を要約するか、複数の記憶に分割して保存してください"
            }
        )


def validate_expires_at(expires_at: str) -> None:
    """expires_at の ISO 8601 形式バリデーション。不正な場合は HTTPException を送出。"""
    try:
        datetime.fromisoformat(expires_at)
    except (ValueError, TypeError):
        raise HTTPException(
            status_code=422,
            detail="expires_at は ISO 8601 形式で指定してください（例: 2025-12-31T23:59:59）"
        )


# 制御文字（タブ \x09・改行 \x0a・復帰 \x0d を除く U+0000–U+001F と DEL U+007F）
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def sanitize_control_chars(text):
    """文字列からタブ・改行・復帰以外の制御文字を除去する（JSON堅牢化）。

    ANSI エスケープシーケンス（ESC=U+001B）や生のページトークン制御文字が
    保存されるのを防ぐ。タブ・改行・復帰は通常のテキストとして保持する。
    """
    if not isinstance(text, str):
        return text
    return _CONTROL_CHARS_RE.sub("", text)


def sanitize_metadata(metadata: dict) -> dict:
    """metadata 内の文字列値から制御文字を再帰的に除去する。"""
    def _clean(value):
        if isinstance(value, str):
            return sanitize_control_chars(value)
        if isinstance(value, list):
            return [_clean(v) for v in value]
        if isinstance(value, dict):
            return {k: _clean(v) for k, v in value.items()}
        return value

    return {k: _clean(v) for k, v in metadata.items()}


def enforce_type_metadata(entry: "MemoryEntry", current_user: "Optional[CurrentUser]") -> list[str]:
    """type別メタデータの自動補完・検証を行う。

    - todo: owner 未指定なら認証principal（匿名・管理者を除く）から自動補完。
            補完できない場合は 400 で弾かず警告を返す（後方互換維持）。
            status 未指定なら 'pending' を補完。
    - enum 違反（例: status が pending/done 以外）は 422 エラー。

    Returns:
        非致命的な警告メッセージのリスト。
    """
    warnings: list[str] = []
    schema = TYPE_METADATA_SCHEMA.get(entry.type.value)
    if not schema:
        return warnings

    md = entry.metadata
    warned_keys: set[str] = set()  # 既に専用メッセージで警告したキー（汎用チェックでの重複を防ぐ）

    # todo の owner 自動補完
    if entry.type == MemoryType.TODO and not md.get("owner"):
        principal = current_user.user_id if current_user else None
        if principal and principal not in ("anonymous", "admin"):
            md["owner"] = principal
        else:
            warnings.append(
                "type=todo に metadata.owner が未指定です。"
                "owner の無い todo は /my/todos の owner フィルタに現れません。"
                "isac-todo スキル経由での登録、または metadata.owner の明示指定を推奨します。"
            )
            warned_keys.add("owner")

    # デフォルト値の補完（status など）
    for key, default_value in schema.get("defaults", {}).items():
        if not md.get(key):
            md[key] = default_value

    # required キーの欠落チェック（補完後にまだ無いものを警告）
    # 専用メッセージで既に警告済みのキー（owner 等）は重複させない
    for key in schema.get("required", []):
        if not md.get(key) and key not in warned_keys:
            warnings.append(f"type={entry.type.value} に metadata.{key} が未指定です。")

    # enum 検証（不正値は明確なエラー）
    for key, allowed in schema.get("enum", {}).items():
        if key in md and md[key] not in allowed:
            raise HTTPException(
                status_code=422,
                detail=f"metadata.{key} は {allowed} のいずれかである必要があります（指定値: {md[key]}）"
            )

    return warnings


def generate_id() -> str:
    """ユニークIDを生成"""
    import uuid
    return str(uuid.uuid4())[:8]


def generate_api_key() -> str:
    """APIキーを生成"""
    return f"isac_{secrets.token_urlsafe(32)}"


def hash_api_key(api_key: str) -> str:
    """APIキーをハッシュ化"""
    return hashlib.sha256(api_key.encode()).hexdigest()


def create_summary(content: str, max_length: int = 100) -> str:
    """コンテンツから要約を生成"""
    first_line = content.split("\n")[0].strip()
    if len(first_line) <= max_length:
        return first_line
    return first_line[:max_length-3] + "..."


_ASCII_KEYWORD_RE = re.compile(r"[a-z0-9][a-z0-9 ./+-]*")


@lru_cache(maxsize=512)
def _keyword_pattern(keyword: str) -> "re.Pattern[str]":
    return re.compile(r"(?<![a-z0-9])" + re.escape(keyword) + r"s?(?![a-z0-9])")


def has_keyword(text_lower: str, keyword: str) -> bool:
    """小文字にした本文に keyword が語として出てくるか。

    英数字の keyword は、前後が英数字でないときだけ当たりとする（複数形の s は許す）。以前は部分文字列で見ていたため、
    "build" の中の "ui"、"mysqldb" の中の "db" のような別の語の一部に当たっていた。
    日本語の隣は語の切れ目として扱う（「DBの設計」の "db" は当たり。正規表現の \b は日本語の文字を語の一部と見るので使わない）。
    日本語の keyword は部分文字列で見る（語の切れ目が無いため）。
    """
    if _ASCII_KEYWORD_RE.fullmatch(keyword):
        return _keyword_pattern(keyword).search(text_lower) is not None
    return keyword in text_lower


def auto_detect_category(content: str, file_path: Optional[str] = None) -> Optional[str]:
    """コンテンツやファイルパスからカテゴリを推定する（category を指定しない保存のための、おおまかな既定値）。

    本文に出てくる語から決めるので、主題とずれることがある（例: テスト環境の説明に出てくる "mysql" で database になる）。
    呼び出し側が主題を分かっているなら category を指定すること（自動要約は必ず指定する）。
    """
    content_lower = content.lower()
    path_lower = (file_path or "").lower()

    def has(*keywords: str) -> bool:
        return any(has_keyword(content_lower, k) for k in keywords)

    # ファイルパスからの推定
    if file_path:
        # テスト
        if '/test' in path_lower or '_test.' in path_lower or 'test_' in path_lower or '.test.' in path_lower:
            return "test"
        # ドキュメント
        if path_lower.endswith('.md') or '/docs/' in path_lower or 'readme' in path_lower:
            return "docs"
        # フロントエンド
        if any(x in path_lower for x in ['/components/', '/pages/', '/views/', '/src/app/']):
            return "frontend"
        if any(path_lower.endswith(x) for x in ['.tsx', '.jsx', '.vue', '.svelte']):
            return "frontend"
        # バックエンド
        if any(x in path_lower for x in ['/api/', '/server/', '/backend/', '/routes/']):
            return "backend"
        # インフラ
        if any(x in path_lower for x in ['docker', 'kubernetes', 'k8s', '.yml', '.yaml', 'terraform', 'ansible']):
            if 'docker' in path_lower or 'compose' in path_lower:
                return "infra"

    # コンテンツからの推定
    # セキュリティ
    if has('セキュリティ', 'security', '認証', 'authentication', 'auth', '暗号', 'encrypt', 'encryption', 'jwt', 'oauth'):
        return "security"
    # データベース
    if has('データベース', 'database', 'db', 'sql', 'postgres', 'postgresql', 'mysql', 'mongodb', 'redis', 'sqlite', 'マイグレーション'):
        return "database"
    # API
    if has('api', 'エンドポイント', 'endpoint', 'rest', 'graphql', 'grpc'):
        return "api"
    # アーキテクチャ
    if has('アーキテクチャ', 'architecture', '設計', 'design', 'パターン', 'pattern'):
        return "architecture"
    # UI
    if has('ui', 'ux', 'デザイン', 'レイアウト', 'スタイル', 'css'):
        return "ui"
    # テスト
    if has('テスト', 'test', 'testing', 'pytest', 'jest', 'unittest'):
        return "test"
    # インフラ
    if has('インフラ', 'infrastructure', 'deploy', 'デプロイ', 'ci/cd', 'pipeline'):
        return "infra"
    # フロントエンド
    if has('フロントエンド', 'frontend', 'react', 'vue', 'angular', 'next.js', 'コンポーネント'):
        return "frontend"
    # バックエンド
    if has('バックエンド', 'backend', 'サーバー', 'server', 'fastapi', 'django', 'flask'):
        return "backend"

    return None


def auto_extract_tags(content: str, file_path: Optional[str] = None) -> list[str]:
    """コンテンツやファイルパスからタグを自動抽出する（tags を指定しない保存のための既定値）。

    本文に出てくる語を拾うだけなので、主題でない語（環境の説明に出てくるだけの製品名など）もタグになる。
    そのため、呼び出し側が tags を指定したときは使わない（store_entry_tx を参照）。
    """
    tags = set()
    content_lower = content.lower()

    # ファイル名をタグに
    if file_path:
        # ファイル名（拡張子なし）
        filename = file_path.split('/')[-1]
        name_without_ext = filename.rsplit('.', 1)[0] if '.' in filename else filename
        # スネークケースやケバブケースを分割
        parts = re.split(r'[-_]', name_without_ext.lower())
        for part in parts:
            if len(part) >= 3 and part not in ['the', 'and', 'for', 'test', 'spec']:
                tags.add(part)

    # キーワードマッチング（「エラー」「error」は外した。ほとんどの記憶に出てきて、主題を表さないため）
    keyword_patterns = [
        # 技術スタック
        ('python', 'python'), ('javascript', 'javascript'), ('typescript', 'typescript'),
        ('react', 'react'), ('vue', 'vue'), ('next.js', 'nextjs'), ('nuxt', 'nuxt'),
        ('fastapi', 'fastapi'), ('django', 'django'), ('flask', 'flask'),
        ('postgresql', 'postgresql'), ('postgres', 'postgresql'), ('mysql', 'mysql'),
        ('mongodb', 'mongodb'), ('redis', 'redis'), ('sqlite', 'sqlite'),
        ('docker', 'docker'), ('kubernetes', 'kubernetes'), ('k8s', 'kubernetes'),
        ('aws', 'aws'), ('gcp', 'gcp'), ('azure', 'azure'),
        # 概念
        ('jwt', 'jwt'), ('oauth', 'oauth'), ('api', 'api'), ('rest', 'rest'),
        ('graphql', 'graphql'), ('websocket', 'websocket'),
        ('認証', 'auth'), ('authentication', 'auth'), ('authorization', 'auth'),
        ('キャッシュ', 'cache'), ('cache', 'cache'),
        ('ログ', 'logging'), ('logging', 'logging'),
        ('パフォーマンス', 'performance'), ('performance', 'performance'),
    ]

    for pattern, tag in keyword_patterns:
        if has_keyword(content_lower, pattern):
            tags.add(tag)

    # 最大10個まで
    return sorted(tags)[:MAX_TAGS]


MAX_TAGS = 10


def merge_tags(explicit: list[str], content: str, file_path: Optional[str] = None) -> list[str]:
    """保存するタグを決める（最大 MAX_TAGS 個）。

    - tags の指定があれば、それだけを使う（指定の順のまま。重複と空は除く）。本文から拾ったタグは足さない。
      書き手（人・AI）が主題として選んだタグに、本文に出てくるだけの語を混ぜると、検索で関係の薄い記憶が上に来るため。
    - 指定が無ければ、本文とファイル名から拾う（auto_extract_tags）。
    以前は「指定 + 自動」を set にまとめてから先頭 10 個を取っていたので、10 個を超えると指定したタグが落ちることがあった。
    """
    seen: set[str] = set()
    cleaned: list[str] = []
    for tag in explicit:
        t = tag.strip()
        if t and t not in seen:
            seen.add(t)
            cleaned.append(t)
    if cleaned:
        return cleaned[:MAX_TAGS]
    return auto_extract_tags(content, file_path)


# 1 件の記憶が層の予算に占めてよい割合（長い記憶 1 件で層が埋まり、ほかの関連する記憶が入らなくなるのを防ぐ）
BUDGET_PER_ITEM_RATIO = 0.5
# 切り詰めて入れるときの最小のトークン数（これより残りが少なければ、切り詰めても意味のある長さにならない）
BUDGET_MIN_TRUNCATED_TOKENS = 40
TRUNCATION_MARK = "…（以下略。全文は GET /memory/{id}）"
SUMMARY_MARK = "（要約。全文は GET /memory/{id}）"


def truncate_to_tokens(text: str, max_tokens: int, memory_id: str = "") -> str:
    """text を max_tokens 以内に切り詰める（末尾に省略の印を付ける。印の分も含めて収める）"""
    if count_tokens(text) <= max_tokens:
        return text
    mark = TRUNCATION_MARK.replace("{id}", memory_id or "{id}")
    limit = max(1, max_tokens - count_tokens(mark))
    chars = max(1, int(len(text) * limit / max(1, count_tokens(text))))
    while chars > 1 and count_tokens(text[:chars].rstrip() + mark) > max_tokens:
        chars = int(chars * 0.9)
    return text[:chars].rstrip() + mark


def select_within_budget(
    memories: list[MemoryResponse],
    max_tokens: int
) -> list[MemoryResponse]:
    """関連の強い順に並んだ記憶から、トークン予算内に収まるものを選ぶ。

    以前は、予算を超える記憶に当たった時点で残りをすべて打ち切っていた（関連の最も強い記憶が長いと、その層に 1 件も入らなかった）。
    入りきらない記憶（1 件が層の予算の BUDGET_PER_ITEM_RATIO を超える、または残りの予算を超える）は、短くして入れる:
    1. 書き手が書いた要約（summary_source=writer）が収まるなら、本文の代わりに要約を入れる（abridged="summary"）
    2. そうでなければ、本文を先頭から切り詰めて入れる（abridged="truncated"）。1 行目からの機械的な要約は使わない（質が低い）
    残りが BUDGET_MIN_TRUNCATED_TOKENS 未満で短くしても意味のある長さにならなければ、飛ばして次の記憶を見る（打ち切らない）
    """
    if max_tokens <= 0:
        return []
    per_item = max(BUDGET_MIN_TRUNCATED_TOKENS, int(max_tokens * BUDGET_PER_ITEM_RATIO))
    selected = []
    total = 0
    for memory in memories:
        remaining = max_tokens - total
        if remaining < min(memory.tokens, BUDGET_MIN_TRUNCATED_TOKENS):
            continue
        limit = min(per_item, remaining)
        if memory.tokens > limit:
            if limit < BUDGET_MIN_TRUNCATED_TOKENS:
                continue
            summary_content = (memory.summary or "").rstrip() + SUMMARY_MARK.replace("{id}", memory.id)
            if memory.summary_source == "writer" and memory.summary and count_tokens(summary_content) <= limit:
                memory = memory.model_copy(update={"content": summary_content, "tokens": count_tokens(summary_content), "abridged": "summary"})
            else:
                content = truncate_to_tokens(memory.content, limit, memory.id)
                memory = memory.model_copy(update={"content": content, "tokens": count_tokens(content), "abridged": "truncated"})
        selected.append(memory)
        total += memory.tokens
    return selected


# ============================================================
# データベース
# ============================================================

@contextmanager
def get_db():
    """データベース接続を取得"""
    Path(DATABASE_PATH).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DATABASE_PATH)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


def init_db():
    """データベースを初期化"""
    with get_db() as conn:
        # スキーママイグレーション: 旧スキーマ(project_id)から新スキーマ(scope)への移行
        cursor = conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='memories'")
        if cursor.fetchone():
            # memoriesテーブルが存在する場合、スキーマをチェック
            cursor = conn.execute("PRAGMA table_info(memories)")
            columns = {row[1] for row in cursor.fetchall()}
            if "project_id" in columns and "scope" not in columns:
                # 旧スキーマ: マイグレーション実行
                print("Migrating database from v1 to v2...")
                conn.execute("ALTER TABLE memories RENAME TO memories_old")
                conn.commit()

        # チーム
        conn.execute("""
            CREATE TABLE IF NOT EXISTS teams (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)

        # ユーザー
        conn.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                team_id TEXT REFERENCES teams(id),
                api_key_hash TEXT UNIQUE,
                role TEXT DEFAULT 'member',
                created_at TEXT NOT NULL,
                last_accessed_at TEXT
            )
        """)

        # プロジェクトメンバー
        conn.execute("""
            CREATE TABLE IF NOT EXISTS project_members (
                project_id TEXT NOT NULL,
                user_id TEXT REFERENCES users(id),
                role TEXT DEFAULT 'member',
                created_at TEXT NOT NULL,
                PRIMARY KEY (project_id, user_id)
            )
        """)

        # 記憶
        conn.execute("""
            CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY,
                scope TEXT NOT NULL,
                scope_id TEXT,
                type TEXT NOT NULL,
                content TEXT NOT NULL,
                summary TEXT,
                importance REAL DEFAULT 0.5,
                metadata TEXT,
                category TEXT,
                tags TEXT,
                created_by TEXT,
                created_at TEXT NOT NULL,
                expires_at TEXT,
                access_count INTEGER DEFAULT 0,
                last_accessed_at TEXT
            )
        """)

        # category, tags カラムの追加（既存DBへのマイグレーション）
        try:
            conn.execute("ALTER TABLE memories ADD COLUMN category TEXT")
        except sqlite3.OperationalError:
            pass  # カラムが既に存在する場合は無視
        try:
            conn.execute("ALTER TABLE memories ADD COLUMN tags TEXT")
        except sqlite3.OperationalError:
            pass  # カラムが既に存在する場合は無視

        # deprecated, superseded_by カラムの追加（記憶の廃止機能）
        try:
            conn.execute("ALTER TABLE memories ADD COLUMN deprecated BOOLEAN DEFAULT FALSE")
        except sqlite3.OperationalError:
            pass  # カラムが既に存在する場合は無視
        try:
            conn.execute("ALTER TABLE memories ADD COLUMN superseded_by TEXT")
        except sqlite3.OperationalError:
            pass  # カラムが既に存在する場合は無視

        # 出どころ・暫定・版（docs/DESIGN_memory_api_v2.md）
        for column, ddl in [
            ("source", "TEXT"), ("session_id", "TEXT"), ("source_ref", "TEXT"),
            ("provisional", "INTEGER DEFAULT 0"), ("revision", "INTEGER DEFAULT 1"), ("memory_key", "TEXT"),
            ("summary_source", "TEXT"),
            ("review_flag", "TEXT"), ("review_reason", "TEXT"), ("review_flagged_at", "TEXT"),
            ("review_checked_at", "TEXT"),
        ]:
            try:
                conn.execute(f"ALTER TABLE memories ADD COLUMN {column} {ddl}")
            except sqlite3.OperationalError:
                pass  # カラムが既に存在する場合は無視
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_session ON memories(session_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_source ON memories(source)")
        # key での保存（upsert）: 同じスコープの有効な記憶では key は一意（廃止済みは対象外）
        conn.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_key ON memories(scope, IFNULL(scope_id, ''), memory_key)
            WHERE memory_key IS NOT NULL AND (deprecated IS NULL OR deprecated = FALSE)
        """)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_review_flag ON memories(review_flag)")
        # 記憶へのフィードバック（作業中に、注入された記憶が古い・誤り・役に立ったと報告されたもの）
        conn.execute("""
            CREATE TABLE IF NOT EXISTS memory_feedback (
                id TEXT PRIMARY KEY,
                memory_id TEXT NOT NULL,
                verdict TEXT NOT NULL,
                reason TEXT,
                session_id TEXT,
                actor TEXT,
                created_by TEXT,
                created_at TEXT NOT NULL
            )
        """)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_feedback_memory ON memory_feedback(memory_id)")
        # 自動で行われた変更の抜き取り監査の結果（誤りの率を測り、自動化の範囲を決める。設計書 §6）
        conn.execute("""
            CREATE TABLE IF NOT EXISTS auto_change_audits (
                change_id TEXT PRIMARY KEY,
                kind TEXT,
                verdict TEXT NOT NULL,
                note TEXT,
                audited_by TEXT,
                audited_at TEXT NOT NULL
            )
        """)

        # 版の履歴: 上書き（PATCH）の前の版を残す
        conn.execute("""
            CREATE TABLE IF NOT EXISTS memory_revisions (
                memory_id TEXT NOT NULL,
                revision INTEGER NOT NULL,
                content TEXT NOT NULL,
                summary TEXT,
                category TEXT,
                tags TEXT,
                importance REAL,
                metadata TEXT,
                expires_at TEXT,
                provisional INTEGER,
                source_ref TEXT,
                changed_by TEXT,
                changed_at TEXT NOT NULL,
                PRIMARY KEY (memory_id, revision)
            )
        """)

        # 未完了の todo の期限を外す（以前は保存から 30 日で期限切れになり、一覧から黙って消えていた）。
        # 期限切れで見えなくなっていた未完了の todo も、これで一覧に戻る。完了済み（done）はそのまま。冪等。
        restored = migrations.clear_pending_todo_expiry(conn)
        # 決定と知見の期限を外し（消さずに残す）、保存から 1 年たったものに「要確認」の印を付ける。冪等
        unexpired = migrations.clear_decision_knowledge_expiry(conn)
        if unexpired:
            print(f"[migration] 決定・知見 {unexpired} 件の有効期限を外した")
        flagged = migrations.flag_aged_memories(conn, REVIEW_AFTER_DAYS, AGED_REVIEW_REASON)
        if flagged:
            print(f"[migration] 保存から1年たった決定・知見 {flagged} 件に「要確認」の印を付けた")
        if restored:
            print(f"[migration] 未完了の todo {restored} 件の有効期限を外した")

        # 監査ログ
        conn.execute("""
            CREATE TABLE IF NOT EXISTS audit_logs (
                id TEXT PRIMARY KEY,
                user_id TEXT,
                action TEXT NOT NULL,
                resource_type TEXT,
                resource_id TEXT,
                details TEXT,
                ip_address TEXT,
                created_at TEXT NOT NULL
            )
        """)

        # インデックス
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, scope_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memories_deprecated ON memories(deprecated)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at)")

        # 旧データのマイグレーション
        cursor = conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='memories_old'")
        if cursor.fetchone():
            print("Migrating old memories to new schema...")
            conn.execute("""
                INSERT INTO memories (id, scope, scope_id, type, content, summary, importance, metadata, created_at, access_count, last_accessed_at)
                SELECT id, 'project', project_id, type, content, summary, importance, metadata, created_at, access_count, last_accessed_at
                FROM memories_old
            """)
            conn.execute("DROP TABLE memories_old")
            print("Migration completed!")

        conn.commit()


init_db()


# ============================================================
# レート制限
# ============================================================

rate_limit_store: dict[str, list[float]] = defaultdict(list)


def check_rate_limit(identifier: str) -> bool:
    """レート制限をチェック"""
    now = datetime.utcnow().timestamp()
    window_start = now - RATE_LIMIT_WINDOW

    # 古いエントリを削除
    rate_limit_store[identifier] = [
        t for t in rate_limit_store[identifier] if t > window_start
    ]

    # 制限チェック
    if len(rate_limit_store[identifier]) >= RATE_LIMIT_REQUESTS:
        return False

    rate_limit_store[identifier].append(now)
    return True


# ============================================================
# 認証・認可
# ============================================================

class CurrentUser:
    def __init__(self, user_id: str, team_id: Optional[str], role: str, is_admin: bool = False):
        self.user_id = user_id
        self.team_id = team_id
        self.role = role
        self.is_admin = is_admin
        self._project_roles: dict[str, str] = {}

    def load_project_roles(self):
        """プロジェクト権限をロード"""
        with get_db() as conn:
            cursor = conn.execute(
                "SELECT project_id, role FROM project_members WHERE user_id = ?",
                (self.user_id,)
            )
            self._project_roles = {row["project_id"]: row["role"] for row in cursor.fetchall()}

    def project_ids(self) -> list[str]:
        """メンバーになっているプロジェクトの ID"""
        if not self._project_roles:
            self.load_project_roles()
        return sorted(self._project_roles)

    def can_access_project(self, project_id: str) -> bool:
        """プロジェクトへのアクセス権を確認"""
        if self.is_admin:
            return True
        if not self._project_roles:
            self.load_project_roles()
        return project_id in self._project_roles

    def can_write_project(self, project_id: str) -> bool:
        """プロジェクトへの書き込み権を確認"""
        if self.is_admin:
            return True
        if not self._project_roles:
            self.load_project_roles()
        role = self._project_roles.get(project_id)
        return role in ("admin", "member")


async def get_current_user(
    request: Request,
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    x_api_key: Optional[str] = Header(None, alias="X-API-Key")
) -> Optional[CurrentUser]:
    """現在のユーザーを取得"""

    # APIキーを取得（Bearerトークン or X-API-Keyヘッダー）
    api_key = None
    if credentials:
        api_key = credentials.credentials
    elif x_api_key:
        api_key = x_api_key

    # 認証が不要な場合
    if not REQUIRE_AUTH and not api_key:
        return CurrentUser(user_id="anonymous", team_id=None, role="member", is_admin=True)

    if not api_key:
        if REQUIRE_AUTH:
            raise HTTPException(status_code=401, detail="API key required")
        return None

    # 管理者キーチェック
    if ADMIN_API_KEY and api_key == ADMIN_API_KEY:
        return CurrentUser(user_id="admin", team_id=None, role="admin", is_admin=True)

    # ユーザー検索
    api_key_hash = hash_api_key(api_key)
    with get_db() as conn:
        cursor = conn.execute(
            "SELECT id, team_id, role FROM users WHERE api_key_hash = ?",
            (api_key_hash,)
        )
        row = cursor.fetchone()

        if not row:
            raise HTTPException(status_code=401, detail="Invalid API key")

        # 最終アクセス更新
        conn.execute(
            "UPDATE users SET last_accessed_at = ? WHERE id = ?",
            (datetime.utcnow().isoformat(), row["id"])
        )
        conn.commit()

        return CurrentUser(
            user_id=row["id"],
            team_id=row["team_id"],
            role=row["role"],
            is_admin=row["role"] == "admin"
        )


def readable_scope_filter(user: Optional["CurrentUser"], alias: str = "") -> tuple[str, list]:
    """この利用者が読める記憶に絞る SQL の条件（" AND (...)" の形）と引数。管理者（認証なしの既定を含む）は絞らない。

    読める記憶: global（全員）／自分のチームの team ／メンバーになっているプロジェクトの project。
    認証を有効にしても以前は絞っておらず、どのプロジェクトのメンバーでもない利用者が /search で他のプロジェクトの記憶を読めた。
    """
    if user is None or user.is_admin:
        return "", []
    p = f"{alias}." if alias else ""
    clauses = [f"{p}scope = 'global'"]
    params: list = []
    if user.team_id:
        clauses.append(f"({p}scope = 'team' AND {p}scope_id = ?)")
        params.append(user.team_id)
    projects = user.project_ids()
    if projects:
        clauses.append(f"({p}scope = 'project' AND {p}scope_id IN ({','.join('?' * len(projects))}))")
        params += projects
    return " AND (" + " OR ".join(clauses) + ")", params


def can_read_memory(user: Optional["CurrentUser"], row) -> bool:
    """この利用者がこの記憶（memories の行）を読めるか。条件は readable_scope_filter と同じ"""
    if user is None or user.is_admin:
        return True
    scope, scope_id = row["scope"], row["scope_id"]
    if scope == "global":
        return True
    if scope == "team":
        return bool(user.team_id) and scope_id == user.team_id
    if scope == "project":
        return scope_id in user.project_ids()
    return False


def fetch_readable_memory(conn: sqlite3.Connection, user: Optional["CurrentUser"], memory_id: str, columns: str = "*"):
    """記憶を 1 件読む。無い・読めないときは 404（読めない記憶があることも知らせない）"""
    row = conn.execute(f"SELECT {columns}, scope, scope_id FROM memories WHERE id = ?", (memory_id,)).fetchone()
    if not row or not can_read_memory(user, row):
        raise HTTPException(status_code=404, detail="Memory not found")
    return row


def require_admin_user(user: Optional["CurrentUser"]) -> None:
    """管理者（認証なしの既定を含む）でなければ 403"""
    if user is not None and not user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")


def require_project_access(user: Optional["CurrentUser"], project_id: str) -> None:
    """プロジェクトのメンバー（管理者を含む）でなければ 403"""
    if user is not None and not user.can_access_project(project_id):
        raise HTTPException(status_code=403, detail="No access to this project")


def require_auth(func):
    """認証必須デコレータ"""
    @wraps(func)
    async def wrapper(*args, **kwargs):
        user = kwargs.get("current_user")
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required")
        return await func(*args, **kwargs)
    return wrapper


def require_admin(func):
    """管理者権限必須デコレータ"""
    @wraps(func)
    async def wrapper(*args, **kwargs):
        user = kwargs.get("current_user")
        if not user or not user.is_admin:
            raise HTTPException(status_code=403, detail="Admin access required")
        return await func(*args, **kwargs)
    return wrapper


# ============================================================
# 監査ログ
# ============================================================

def actor_of(x_isac_actor: Optional[str]) -> Optional[str]:
    """X-ISAC-Actor ヘッダの値（自動要約のワーカーなど、誰の代わりに操作したか）。64 文字までの英小文字・数字と :_- だけ"""
    if x_isac_actor and re.fullmatch(r"[a-z0-9:_\-]{1,64}", x_isac_actor.strip()):
        return x_isac_actor.strip()
    return None


def log_audit(
    user_id: Optional[str],
    action: str,
    resource_type: Optional[str] = None,
    resource_id: Optional[str] = None,
    details: Optional[dict] = None,
    ip_address: Optional[str] = None
):
    """監査ログを記録"""
    with get_db() as conn:
        conn.execute("""
            INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, ip_address, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            generate_id(),
            user_id,
            action,
            resource_type,
            resource_id,
            json.dumps(details) if details else None,
            ip_address,
            datetime.utcnow().isoformat()
        ))
        conn.commit()


# ============================================================
# ヘルパー関数
# ============================================================

def row_to_memory(row: sqlite3.Row) -> MemoryResponse:
    """DBの行をMemoryResponseに変換"""
    content = row["content"]
    # tagsはJSON配列として保存されている
    tags_raw = row["tags"] if "tags" in row.keys() else None
    tags = json.loads(tags_raw) if tags_raw else []
    return MemoryResponse(
        id=row["id"],
        scope=MemoryScope(row["scope"]),
        scope_id=row["scope_id"],
        type=MemoryType(row["type"]),
        content=content,
        summary=row["summary"],
        importance=row["importance"],
        metadata=json.loads(row["metadata"] or "{}"),
        category=row["category"] if "category" in row.keys() else None,
        tags=tags,
        created_by=row["created_by"],
        created_at=row["created_at"],
        tokens=count_tokens(content),
        expires_at=row["expires_at"] if "expires_at" in row.keys() else None,
        deprecated=bool(row["deprecated"]) if "deprecated" in row.keys() else False,
        superseded_by=row["superseded_by"] if "superseded_by" in row.keys() else None,
        source=row["source"] if "source" in row.keys() else None,
        session_id=row["session_id"] if "session_id" in row.keys() else None,
        source_ref=row["source_ref"] if "source_ref" in row.keys() else None,
        provisional=bool(row["provisional"]) if "provisional" in row.keys() and row["provisional"] else False,
        revision=row["revision"] if "revision" in row.keys() and row["revision"] else 1,
        key=row["memory_key"] if "memory_key" in row.keys() else None,
        summary_source=row["summary_source"] if "summary_source" in row.keys() else None,
        review_flag=row["review_flag"] if "review_flag" in row.keys() else None,
        review_reason=row["review_reason"] if "review_reason" in row.keys() else None,
        review_flagged_at=row["review_flagged_at"] if "review_flagged_at" in row.keys() else None,
    )


# ============================================================
# API エンドポイント: ヘルスチェック
# ============================================================

@app.get("/health")
async def health():
    """ヘルスチェック"""
    return {
        "status": "healthy",
        "service": "isac-memory",
        "version": "2.1.0",
        "auth_required": REQUIRE_AUTH,
        "uptime_seconds": round(time.time() - _START_TIME, 1),
        # 照合の候補が上限に近づいた種類（無ければ空）。上限を上げるか、古い記憶を整理する目安
        "candidate_pressure": _candidate_pressure,
    }


# ============================================================
# API エンドポイント: 記憶管理
# ============================================================

def prepare_entry(entry: "MemoryEntry", current_user: Optional["CurrentUser"]) -> list[str]:
    """保存の前の検証・無害化・権限チェック。警告（owner 未指定など）を返す。"""
    validate_content_not_empty(entry.content)
    validate_content_length(entry.content)
    if entry.expires_at:
        validate_expires_at(entry.expires_at)

    # 制御文字サニタイズ（保存データに生制御文字が残らないようにする＝JSON堅牢化の根本対策）
    entry.content = sanitize_control_chars(entry.content)
    if entry.summary:
        entry.summary = sanitize_control_chars(entry.summary)
    entry.metadata = sanitize_metadata(entry.metadata)

    # type別メタデータの自動補完・検証（todo の owner 自動補完、status 既定値、enum 検証）
    warnings = enforce_type_metadata(entry, current_user)

    # スコープに応じた権限チェック
    if entry.scope == MemoryScope.PROJECT and entry.scope_id:
        if current_user and not current_user.can_write_project(entry.scope_id):
            raise HTTPException(status_code=403, detail="No write access to this project")

    if entry.scope == MemoryScope.TEAM:
        if current_user and current_user.team_id:
            entry.scope_id = entry.scope_id or current_user.team_id
        elif entry.scope_id is None:
            raise HTTPException(status_code=400, detail="team scope requires scope_id")
        # 他のチームの記憶には書けない（以前は scope_id を指定すれば、どのチームにも書けた）
        if current_user and not current_user.is_admin and entry.scope_id != current_user.team_id:
            raise HTTPException(status_code=403, detail="No write access to this team")

    # 閲覧だけの利用者（role: viewer）は、全体共有・チーム共有にも書けない
    if entry.scope in (MemoryScope.GLOBAL, MemoryScope.TEAM) and current_user and not current_user.is_admin \
            and current_user.role == UserRole.VIEWER.value:
        raise HTTPException(status_code=403, detail="Viewers cannot write shared memories")
    return warnings


def save_revision_tx(conn: sqlite3.Connection, row: sqlite3.Row, changed_by: Optional[str]) -> int:
    """上書きの前の版を memory_revisions に残し、次の版の番号を返す（コミットは呼び出し側）。"""
    current_revision = (row["revision"] if "revision" in row.keys() else None) or 1
    conn.execute("""
        INSERT OR REPLACE INTO memory_revisions
            (memory_id, revision, content, summary, category, tags, importance, metadata, expires_at, provisional, source_ref, changed_by, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, (
        row["id"], current_revision, row["content"], row["summary"], row["category"], row["tags"], row["importance"],
        row["metadata"], row["expires_at"], row["provisional"] if "provisional" in row.keys() else 0,
        row["source_ref"] if "source_ref" in row.keys() else None,
        changed_by, datetime.utcnow().isoformat(),
    ))
    return current_revision + 1


def store_entry_tx(conn: sqlite3.Connection, entry: "MemoryEntry", current_user: Optional["CurrentUser"]) -> dict:
    """記憶を 1 件保存する（コミットは呼び出し側）。key があり、同じ key の有効な記憶があれば上書きする。

    prepare_entry を済ませた entry を渡すこと。/store と /batch で共有する。
    """
    user_id = current_user.user_id if current_user else None
    now = datetime.utcnow().isoformat()
    warnings: list[str] = []

    # key が同じ有効な記憶（廃止済みは除く。廃止済みを生き返らせない）
    existing = None
    if entry.key:
        existing = conn.execute("""
            SELECT * FROM memories
            WHERE scope = ? AND IFNULL(scope_id, '') = IFNULL(?, '') AND memory_key = ?
            AND (deprecated IS NULL OR deprecated = FALSE)
        """, (entry.scope.value, entry.scope_id, entry.key)).fetchone()
        # supersedes に自分自身が入っていれば、上書きではなく置き換え（新しい記憶を作り、古い方を廃止する）
        if existing and existing["id"] in entry.supersedes:
            existing = None
    if existing:
        if existing["type"] != entry.type.value:
            raise HTTPException(status_code=409, detail=(
                f"key '{entry.key}' の記憶はタイプ {existing['type']} で、{entry.type.value} には上書きできない。"
                "タイプを変えるときは supersedes で置き換えること"))
        if current_user and not current_user.is_admin and existing["created_by"] != user_id:
            raise HTTPException(status_code=403, detail="Cannot edit others' memories")
        if (entry.source and entry.source != existing["source"]) or (entry.session_id and entry.session_id != existing["session_id"]):
            warnings.append("key が同じ既存の記憶を上書きした。source と session_id は変更できないので、既存の値のまま")
    memory_id = existing["id"] if existing else generate_id()

    # TTL計算（ユーザー指定があればそちらを優先）
    expires_at = entry.expires_at or default_expires_at(entry.type.value, entry.metadata)
    summary = entry.summary or create_summary(entry.content)
    # 要約を書き手が書いたか（writer）、1 行目から機械的に作ったか（auto）。/context の予算を超えたとき、writer の要約だけを代わりに使う
    summary_source = "writer" if entry.summary else "auto"
    # カテゴリ・タグ: 指定がなければ自動推定。タグは指定があればそれだけを使う（merge_tags）
    file_path = entry.metadata.get("file")
    category = entry.category.value if entry.category else auto_detect_category(entry.content, file_path)
    all_tags = merge_tags(entry.tags, entry.content, file_path)

    # supersedes で指定された記憶を廃止する（重複・自分自身は除く）。key の一意制約にぶつからないよう、保存より先に行う
    superseded_ids: list[str] = []
    skipped_ids: list[dict] = []
    processed_ids: set[str] = set()
    for old_id in entry.supersedes:
        if old_id in processed_ids or old_id == memory_id:
            continue
        processed_ids.add(old_id)
        row = conn.execute("SELECT id, created_by FROM memories WHERE id = ?", (old_id,)).fetchone()
        if not row:
            skipped_ids.append({"id": old_id, "reason": "not_found"})
            continue
        # 権限チェック: 作成者または管理者のみ廃止可能
        if current_user and not current_user.is_admin and row["created_by"] and row["created_by"] != user_id:
            skipped_ids.append({"id": old_id, "reason": "permission_denied"})
            continue
        conn.execute("UPDATE memories SET deprecated = TRUE, superseded_by = ? WHERE id = ?", (memory_id, old_id))
        superseded_ids.append(old_id)

    if existing:
        # 上書き: 送られた内容で置き換える（版の履歴に前の版を残す）。source / session_id / 作成者・作成日時は変えない
        revision = save_revision_tx(conn, existing, user_id)
        conn.execute("""
            UPDATE memories
            SET content = ?, summary = ?, summary_source = ?, importance = ?, metadata = ?, category = ?, tags = ?, expires_at = ?,
                source_ref = ?, provisional = ?, revision = ?
            WHERE id = ?
        """, (entry.content, summary, summary_source, entry.importance, json.dumps(entry.metadata), category, json.dumps(all_tags),
              expires_at, entry.source_ref, 1 if entry.provisional else 0, revision, memory_id))
    else:
        revision = 1
        conn.execute("""
            INSERT INTO memories (id, scope, scope_id, type, content, summary, importance, metadata, category, tags, created_by, created_at, expires_at, deprecated,
                                  source, session_id, source_ref, provisional, revision, memory_key, summary_source)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, FALSE, ?, ?, ?, ?, 1, ?, ?)
        """, (memory_id, entry.scope.value, entry.scope_id, entry.type.value, entry.content, summary, entry.importance,
              json.dumps(entry.metadata), category, json.dumps(all_tags), user_id, now, expires_at,
              entry.source, entry.session_id, entry.source_ref, 1 if entry.provisional else 0, entry.key, summary_source))

    return {
        "id": memory_id,
        "created": existing is None,
        "revision": revision,
        "tokens": count_tokens(entry.content),
        "scope": entry.scope,
        "scope_id": entry.scope_id,
        "category": category,
        "tags": all_tags,
        "message": f"Memory {'stored' if existing is None else 'updated by key'} ({entry.scope.value}/{entry.type.value})",
        "superseded_ids": superseded_ids,
        "skipped_supersedes": skipped_ids,
        "warnings": warnings,
    }


@app.post("/store", response_model=StoreResponse)
async def store_memory(
    entry: MemoryEntry,
    request: Request,
    x_isac_actor: Optional[str] = Header(None),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """記憶を保存（key を指定すると、同じ key の記憶があれば上書きする）"""
    user_id = current_user.user_id if current_user else None
    metadata_warnings = prepare_entry(entry, current_user)

    # レート制限
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(user_id or client_ip):
        raise HTTPException(status_code=429, detail="Rate limit exceeded")

    with get_db() as conn:
        result = store_entry_tx(conn, entry, current_user)
        conn.commit()

    log_audit(
        user_id=user_id,
        action="store_memory" if result["created"] else "upsert_memory",
        resource_type="memory",
        resource_id=result["id"],
        details={"actor": actor_of(x_isac_actor), "scope": entry.scope.value, "type": entry.type.value, "key": entry.key,
                 "superseded": result["superseded_ids"], "skipped": result["skipped_supersedes"]},
        ip_address=client_ip
    )
    result["warnings"] = metadata_warnings + result["warnings"]
    return StoreResponse(**result)


BATCH_MAX_OPERATIONS = 50


class BatchOperation(BaseModel):
    """まとめて行う操作の 1 件。op が store なら entry、deprecate なら id（と superseded_by）を指定する。"""
    op: str = Field(..., pattern="^(store|deprecate)$")
    entry: Optional[MemoryEntry] = None
    id: Optional[str] = None
    superseded_by: Optional[str] = None


class BatchRequest(BaseModel):
    operations: list[BatchOperation] = Field(..., min_length=1, max_length=BATCH_MAX_OPERATIONS)


@app.post("/batch")
async def batch_operations(
    body: BatchRequest,
    request: Request,
    x_isac_actor: Optional[str] = Header(None),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """複数の保存（key 付きの上書きを含む）と廃止を、1 つのトランザクションで行う。

    どれか 1 件でも失敗したら全部取り消し、失敗した操作の番号（index）と理由を返す。
    自動要約の 1 回分（複数の記憶の保存と、覆った記憶の置き換え）を、半端な状態を残さずに反映するため。
    """
    user_id = current_user.user_id if current_user else None
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(user_id or client_ip):
        raise HTTPException(status_code=429, detail="Rate limit exceeded")

    results: list[dict] = []
    with get_db() as conn:
        try:
            for index, op in enumerate(body.operations):
                try:
                    if op.op == "store":
                        if op.entry is None:
                            raise HTTPException(status_code=422, detail="store には entry が必要")
                        warnings = prepare_entry(op.entry, current_user)
                        r = store_entry_tx(conn, op.entry, current_user)
                        r["warnings"] = warnings + r["warnings"]
                        r["scope"] = r["scope"].value
                        results.append({"index": index, "op": "store", **r})
                    else:
                        if not op.id:
                            raise HTTPException(status_code=422, detail="deprecate には id が必要")
                        row = conn.execute("SELECT id, created_by FROM memories WHERE id = ?", (op.id,)).fetchone()
                        if not row:
                            raise HTTPException(status_code=404, detail=f"Memory not found: {op.id}")
                        if current_user and not current_user.is_admin and row["created_by"] and row["created_by"] != user_id:
                            raise HTTPException(status_code=403, detail="Cannot deprecate others' memories")
                        conn.execute("UPDATE memories SET deprecated = TRUE, superseded_by = ? WHERE id = ?",
                                     (op.superseded_by, op.id))
                        results.append({"index": index, "op": "deprecate", "id": op.id})
                except HTTPException as e:
                    raise HTTPException(status_code=e.status_code,
                                        detail={"failed_index": index, "op": op.op, "error": e.detail})
                except sqlite3.IntegrityError as e:
                    raise HTTPException(status_code=409,
                                        detail={"failed_index": index, "op": op.op, "error": str(e)})
            conn.commit()
        except Exception:
            conn.rollback()
            raise

    log_audit(
        user_id=user_id,
        action="batch",
        resource_type="memory",
        resource_id=None,
        details={"actor": actor_of(x_isac_actor),
                 "operations": [{"op": ("update" if r["op"] == "store" and not r.get("created", True) else r["op"]), "id": r["id"]}
                                for r in results],
                 "superseded": [i for r in results for i in (r.get("superseded_ids") or [])]},
        ip_address=client_ip
    )
    return {"results": results, "count": len(results)}


class ContextRequest(BaseModel):
    """POST /context/{project_id} の本文（GET のクエリ文字列と同じ項目）"""
    query: str = Field(..., min_length=1, max_length=CONTEXT_MAX_QUERY_LENGTH, description="検索クエリ（プロンプト全文でよい）")
    max_tokens: int = Field(2000, description="最大トークン数")
    category: Optional[MemoryCategory] = None
    include_deprecated: bool = False
    session_id: Optional[str] = Field(None, max_length=128)
    owner: Optional[str] = Field(None, max_length=320, description="この人の未完了の todo のうち、クエリに一致するものを my_todos に入れる")
    debug: bool = Field(False, description="各記憶に score と matched_terms を付ける")
    include_edit_logs: bool = Field(False, description="編集の自動記録（post-edit）も最近の作業に含める")


@app.get("/context/{project_id}", response_model=ContextResponse)
async def get_context(
    project_id: str,
    query: str = Query(..., description="検索クエリ"),
    max_tokens: int = Query(2000, description="最大トークン数"),
    category: Optional[MemoryCategory] = Query(None, description="カテゴリで優先フィルタ"),
    include_deprecated: bool = Query(False, description="廃止済み記憶を含めるか"),
    session_id: Optional[str] = Query(None, description="このセッションが書いた暫定の記憶だけは含める（ほかの暫定の記憶は含めない）"),
    owner: Optional[str] = Query(None, description="この人の未完了の todo のうち、クエリに一致するものを my_todos に入れる"),
    debug: bool = Query(False, description="各記憶に score と matched_terms を付ける"),
    include_edit_logs: bool = Query(False, description="編集の自動記録（post-edit）も最近の作業に含める"),
    request: Request = None,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """階層化されたコンテキストを取得（長いクエリは POST /context/{project_id} を使う）"""
    return build_context(project_id, query, max_tokens, category, include_deprecated, session_id, owner, debug, current_user,
                         include_edit_logs)


@app.post("/context/{project_id}", response_model=ContextResponse)
async def post_context(
    project_id: str,
    body: ContextRequest,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """階層化されたコンテキストを取得（本文で受け取る版。プロンプト全文を URL に載せないため）"""
    return build_context(project_id, body.query, body.max_tokens, body.category, body.include_deprecated,
                         body.session_id, body.owner, body.debug, current_user, body.include_edit_logs)


def build_context(
    project_id: str,
    query: str,
    max_tokens: int,
    category: Optional[MemoryCategory],
    include_deprecated: bool,
    session_id: Optional[str],
    owner: Optional[str],
    debug: bool,
    current_user: Optional[CurrentUser],
    include_edit_logs: bool = False,
) -> ContextResponse:
    """GET / POST の /context で共有する本体"""
    user_id = current_user.user_id if current_user else None
    team_id = current_user.team_id if current_user else None

    # 権限チェック
    if current_user and not current_user.can_access_project(project_id):
        raise HTTPException(status_code=403, detail="No access to this project")

    # トークン予算を分配（owner があれば、最近の作業の 10% を自分の todo に回す）
    global_budget = int(max_tokens * 0.15)   # 15%
    team_budget = int(max_tokens * 0.15)     # 15%
    decision_budget = int(max_tokens * 0.30) # 30%
    recent_budget = int(max_tokens * (0.30 if owner else 0.40))
    todo_budget = int(max_tokens * 0.10) if owner else 0

    now = datetime.utcnow().isoformat()

    def filter_by_query(memories: list[MemoryResponse], fallback: bool = True) -> list[MemoryResponse]:
        """クエリに関連する記憶を関連の強い順に返す（日本語対応。text_match.py を参照）。

        一致が無ければ、渡された順（重要度順・新しい順）の先頭 5 件を返す（従来どおり。fallback=False なら空）。
        カテゴリが指定されていれば、そのカテゴリの記憶を優先する（一致の有無にかかわらず）。
        debug のときは、各記憶に score と matched_terms を付ける。
        """
        detailed = text_match.rank_detailed(memories, query, lambda m: m.content, lambda m: m.tags)
        scored = {id(m): s for s, m, _ in detailed}
        terms = {id(m): t for _, m, t in detailed}
        if category:
            for m in memories:
                if m.category == category.value:
                    scored[id(m)] = scored.get(id(m), 0.0) + CONTEXT_CATEGORY_BONUS
        if not scored:
            if not fallback:
                return []
            head = memories[:5]
            return [m.model_copy(update={"score": 0.0, "matched_terms": []}) for m in head] if debug else head
        order = {id(m): i for i, m in enumerate(memories)}
        matched = [m for m in memories if id(m) in scored]
        matched.sort(key=lambda m: (-scored[id(m)], order[id(m)]))
        if debug:
            matched = [m.model_copy(update={"score": round(scored[id(m)], 4), "matched_terms": terms.get(id(m), [])})
                       for m in matched]
        return matched

    # deprecated フィルタ条件
    deprecated_filter = "" if include_deprecated else "AND (deprecated IS NULL OR deprecated = FALSE)"

    global _last_aged_check
    with get_db() as conn:
        if time.time() - _last_aged_check >= AGED_CHECK_INTERVAL_SECONDS:
            _last_aged_check = time.time()
            if migrations.flag_aged_memories(conn, REVIEW_AFTER_DAYS, AGED_REVIEW_REASON):
                conn.commit()

        # Global knowledge
        cursor = conn.execute(f"""
            SELECT * FROM memories
            WHERE scope = 'global'
            AND (expires_at IS NULL OR expires_at > ?)
            {deprecated_filter}
            AND (COALESCE(provisional, 0) = 0 OR session_id = ?)
            ORDER BY importance DESC, created_at DESC
            LIMIT ?
        """, (now, session_id, CONTEXT_MAX_CANDIDATES))
        global_raw = [row_to_memory(row) for row in cursor.fetchall()]
        note_candidates("context:global", len(global_raw), CONTEXT_MAX_CANDIDATES)
        global_knowledge = select_within_budget(filter_by_query(global_raw), global_budget)

        # Team knowledge
        team_knowledge = []
        if team_id:
            cursor = conn.execute(f"""
                SELECT * FROM memories
                WHERE scope = 'team' AND scope_id = ?
                AND (expires_at IS NULL OR expires_at > ?)
                {deprecated_filter}
                AND (COALESCE(provisional, 0) = 0 OR session_id = ?)
                ORDER BY importance DESC, created_at DESC
                LIMIT ?
            """, (team_id, now, session_id, CONTEXT_MAX_CANDIDATES))
            team_raw = [row_to_memory(row) for row in cursor.fetchall()]
            note_candidates("context:team", len(team_raw), CONTEXT_MAX_CANDIDATES, team_id)
            team_knowledge = select_within_budget(filter_by_query(team_raw), team_budget)

        # Project decisions
        cursor = conn.execute(f"""
            SELECT * FROM memories
            WHERE scope = 'project' AND scope_id = ? AND type = 'decision'
            AND (expires_at IS NULL OR expires_at > ?)
            {deprecated_filter}
            AND (COALESCE(provisional, 0) = 0 OR session_id = ?)
            ORDER BY importance DESC, created_at DESC
            LIMIT ?
        """, (project_id, now, session_id, CONTEXT_MAX_CANDIDATES))
        decisions_raw = [row_to_memory(row) for row in cursor.fetchall()]
        note_candidates("context:project_decisions", len(decisions_raw), CONTEXT_MAX_CANDIDATES, project_id)
        project_decisions = select_within_budget(filter_by_query(decisions_raw), decision_budget)

        # Project recent work
        # 編集の自動記録（post-edit の「X を編集」）は注入しない。中身が薄く、注入の枠を占めていたため（検索では引ける）。
        # source が付く前（PR #102 以前）の記録は metadata.action = 'edit' で見分ける。include_edit_logs=true で含める
        edit_log_filter = "" if include_edit_logs else """
            AND NOT (COALESCE(source, '') = 'hook:post-edit'
                     OR (type = 'work' AND COALESCE(json_extract(metadata, '$.action'), '') = 'edit'))"""
        cursor = conn.execute(f"""
            SELECT * FROM memories
            WHERE scope = 'project' AND scope_id = ? AND type IN ('work', 'knowledge')
            AND (expires_at IS NULL OR expires_at > ?)
            {deprecated_filter}
            AND (COALESCE(provisional, 0) = 0 OR session_id = ?)
            {edit_log_filter}
            ORDER BY created_at DESC
            LIMIT ?
        """, (project_id, now, session_id, CONTEXT_MAX_CANDIDATES))
        recent_raw = [row_to_memory(row) for row in cursor.fetchall()]
        note_candidates("context:project_recent", len(recent_raw), CONTEXT_MAX_CANDIDATES, project_id)
        project_recent = select_within_budget(filter_by_query(recent_raw), recent_budget)

        # 自分の未完了の todo（クエリに一致したものだけ。一致が無ければ入れない）
        my_todos = []
        if owner:
            cursor = conn.execute(f"""
                SELECT * FROM memories
                WHERE scope = 'project' AND scope_id = ? AND type = 'todo'
                AND json_extract(metadata, '$.owner') = ?
                AND COALESCE(json_extract(metadata, '$.status'), 'pending') = 'pending'
                AND (expires_at IS NULL OR expires_at > ?)
                {deprecated_filter}
                ORDER BY importance DESC, created_at DESC
                LIMIT ?
            """, (project_id, owner, now, CONTEXT_MAX_CANDIDATES))
            todos_raw = [row_to_memory(row) for row in cursor.fetchall()]
            note_candidates("context:my_todos", len(todos_raw), CONTEXT_MAX_CANDIDATES, project_id)
            my_todos = select_within_budget(filter_by_query(todos_raw, fallback=False), todo_budget)

        # アクセス記録更新
        all_memories = global_knowledge + team_knowledge + project_decisions + project_recent + my_todos
        memory_ids = [m.id for m in all_memories]
        if memory_ids:
            placeholders = ",".join("?" * len(memory_ids))
            conn.execute(f"""
                UPDATE memories
                SET access_count = access_count + 1, last_accessed_at = ?
                WHERE id IN ({placeholders})
            """, [now] + memory_ids)
            conn.commit()

    total_tokens = sum(m.tokens for m in all_memories)

    return ContextResponse(
        global_knowledge=global_knowledge,
        team_knowledge=team_knowledge,
        project_decisions=project_decisions,
        project_recent=project_recent,
        my_todos=my_todos,
        total_tokens=total_tokens
    )


@app.get("/search")
async def search_memories(
    query: str = Query(...),
    scope: Optional[MemoryScope] = Query(None),
    scope_id: Optional[str] = Query(None),
    type: Optional[MemoryType] = Query(None),
    category: Optional[MemoryCategory] = Query(None, description="カテゴリでフィルタ"),
    tags: Optional[str] = Query(None, description="タグでフィルタ（カンマ区切り）"),
    include_deprecated: bool = Query(False, description="廃止済み記憶を含めるか"),
    source: Optional[str] = Query(None, description="出どころで絞り込む（例: hook:post-edit）"),
    session_id: Optional[str] = Query(None, description="書いたセッションで絞り込む"),
    provisional: Optional[bool] = Query(None, description="true で暫定だけ、false で確定だけ。未指定は両方"),
    fallback: bool = Query(True, description="false なら、クエリに一致する記憶が無いときに空を返す（既定は重要度順の一覧を返す）"),
    review_flag: Optional[str] = Query(None, pattern="^needs_review$", description="needs_review で「要確認」の印が付いた記憶だけ"),
    limit: int = Query(10, le=100),
    offset: int = Query(0, ge=0, description="結果のオフセット"),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """記憶を検索"""
    now = datetime.utcnow().isoformat()

    with get_db() as conn:
        sql = """
            SELECT * FROM memories
            WHERE (expires_at IS NULL OR expires_at > ?)
        """
        params: list = [now]

        # デフォルトで廃止済み記憶を除外
        if not include_deprecated:
            sql += " AND (deprecated IS NULL OR deprecated = FALSE)"

        # 読める記憶だけ（global・自分のチーム・メンバーのプロジェクト）
        scope_sql, scope_params = readable_scope_filter(current_user)
        sql += scope_sql
        params += scope_params

        if scope:
            sql += " AND scope = ?"
            params.append(scope.value)

        if scope_id:
            sql += " AND scope_id = ?"
            params.append(scope_id)

        if type:
            sql += " AND type = ?"
            params.append(type.value)

        if category:
            sql += " AND category = ?"
            params.append(category.value)

        if source:
            sql += " AND source = ?"
            params.append(source)

        if session_id:
            sql += " AND session_id = ?"
            params.append(session_id)

        if provisional is not None:
            sql += " AND COALESCE(provisional, 0) = ?"
            params.append(1 if provisional else 0)

        if review_flag:
            sql += " AND review_flag = ?"
            params.append(review_flag)

        # 照合は候補すべてに対して行う（以前は重要度の上位 (offset+limit)*5 件だけを照合していたため、
        # 重要度の低い記憶はクエリに一致しても見つからなかった）。件数の上限は応答時間の歯止め。
        sql += " ORDER BY importance DESC, created_at DESC LIMIT ?"
        params.append(SEARCH_MAX_CANDIDATES)

        cursor = conn.execute(sql, params)
        all_memories = [row_to_memory(row) for row in cursor.fetchall()]
    note_candidates("search", len(all_memories), SEARCH_MAX_CANDIDATES, scope_id or "")

    # タグでフィルタ（指定されている場合）
    if tags:
        filter_tags = set(t.strip().lower() for t in tags.split(","))
        all_memories = [
            m for m in all_memories
            if filter_tags & set(t.lower() for t in m.tags)
        ]

    # クエリとの照合（日本語対応。text_match.py を参照）。同点は重要度順を保つ
    results = [m for _, m in text_match.rank(all_memories, query, lambda m: m.content, lambda m: m.tags)]

    # 一致が無ければ、従来どおり重要度順の一覧を返す（query=* での一覧取得もこの経路）。
    # fallback=false なら空を返す（自動要約が既存の記憶の候補を探すとき、無関係な記憶を候補にしないため）
    if not results and fallback:
        results = all_memories

    # offset と limit を適用
    results = results[offset:offset + limit]

    return {"memories": results, "count": len(results)}


@app.get("/memory/{memory_id}")
async def get_memory(
    memory_id: str,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """特定の記憶を取得"""
    with get_db() as conn:
        row = fetch_readable_memory(conn, current_user, memory_id)

        now = datetime.utcnow().isoformat()
        conn.execute("""
            UPDATE memories SET access_count = access_count + 1, last_accessed_at = ?
            WHERE id = ?
        """, (now, memory_id))
        conn.commit()

        return row_to_memory(row)


class FeedbackRequest(BaseModel):
    """記憶へのフィードバック。作業中に、注入された記憶が今のコードやドキュメントと合わないと気づいたときなどに送る"""
    verdict: str = Field(..., pattern="^(stale|wrong|useful)$", description="stale（古い）/ wrong（誤り）/ useful（役に立った）")
    reason: Optional[str] = Field(None, max_length=200, description="理由（stale / wrong のときは「要確認」の理由として表示する）")
    session_id: Optional[str] = Field(None, max_length=128)


@app.post("/memory/{memory_id}/feedback")
async def memory_feedback(
    memory_id: str,
    body: FeedbackRequest,
    x_isac_actor: Optional[str] = Header(None),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """記憶へのフィードバックを記録する。stale / wrong は「要確認」の印を付ける（廃止はしない）。useful は記録だけ"""
    if body.verdict in ("stale", "wrong") and not (body.reason and body.reason.strip()):
        raise HTTPException(status_code=422, detail="stale / wrong には reason（なぜ古い・誤りと思ったか）が必要")
    user_id = current_user.user_id if current_user else None
    now = datetime.utcnow().isoformat()
    with get_db() as conn:
        fetch_readable_memory(conn, current_user, memory_id, "id")
        conn.execute("""
            INSERT INTO memory_feedback (id, memory_id, verdict, reason, session_id, actor, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """, (generate_id(), memory_id, body.verdict, body.reason, body.session_id, actor_of(x_isac_actor), user_id, now))
        flagged = body.verdict in ("stale", "wrong")
        if flagged:
            label = "古い可能性" if body.verdict == "stale" else "誤りの可能性"
            conn.execute("""
                UPDATE memories SET review_flag = ?, review_reason = ?, review_flagged_at = ? WHERE id = ?
            """, (REVIEW_FLAG_NEEDS_REVIEW, f"{label}: {body.reason.strip()}"[:200], now, memory_id))
        conn.commit()
    log_audit(user_id=user_id, action="memory_feedback", resource_type="memory", resource_id=memory_id,
              details={"actor": actor_of(x_isac_actor), "verdict": body.verdict, "flagged": flagged})
    return {"memory_id": memory_id, "verdict": body.verdict, "review_flag": REVIEW_FLAG_NEEDS_REVIEW if flagged else None}


@app.get("/auto-changes/summary")
async def auto_changes_summary(
    since: str = Query(..., description="この時刻（ISO 8601）以降の操作を数える"),
    actor: str = Query("auto-summary", description="数える操作者（X-ISAC-Actor の値）"),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """自動で行われた操作の件数（1 日 1 行のまとめ用）。あわせて、今「要確認」の印が付いている記憶の数を返す"""
    validate_expires_at(since)
    if current_user is not None and not current_user.is_admin:
        # 管理者でなければ、読める記憶（global・自分のチーム・メンバーのプロジェクト）の変更だけを数える
        with get_db() as conn:
            changes = list_auto_changes(conn, since, actor, current_user)
            scope_sql, scope_params = readable_scope_filter(current_user)
            needs_review = conn.execute(f"""
                SELECT COUNT(*) FROM memories
                WHERE review_flag = ? AND (deprecated IS NULL OR deprecated = FALSE) {scope_sql}
            """, [REVIEW_FLAG_NEEDS_REVIEW] + scope_params).fetchone()[0]
        counts = {"stored": 0, "updated": 0, "deprecated": 0, "flagged": 0}
        for c in changes:
            counts["deprecated" if c["kind"] == "superseded" else c["kind"]] += 1
        return {"since": since, "actor": actor, "counts": counts, "needs_review_total": needs_review}
    with get_db() as conn:
        rows = conn.execute("""
            SELECT action, details FROM audit_logs
            WHERE created_at >= ? AND json_extract(details, '$.actor') = ?
        """, (since, actor)).fetchall()
        needs_review = conn.execute("""
            SELECT COUNT(*) FROM memories
            WHERE review_flag = ? AND (deprecated IS NULL OR deprecated = FALSE)
        """, (REVIEW_FLAG_NEEDS_REVIEW,)).fetchone()[0]
    counts = {"stored": 0, "updated": 0, "deprecated": 0, "flagged": 0}
    for r in rows:
        d = json.loads(r["details"] or "{}")
        if r["action"] == "store_memory":
            counts["stored"] += 1
        elif r["action"] in ("upsert_memory", "update_memory"):
            counts["updated"] += 1
        elif r["action"] == "deprecate_memory":
            counts["deprecated"] += 1
        elif r["action"] == "memory_feedback" and d.get("flagged"):
            counts["flagged"] += 1
        elif r["action"] == "batch":
            for op in d.get("operations", []):
                key = {"store": "stored", "update": "updated", "deprecate": "deprecated"}.get(op.get("op"))
                if key:
                    counts[key] += 1
        counts["deprecated"] += len(d.get("superseded") or [])
    return {"since": since, "actor": actor, "counts": counts, "needs_review_total": needs_review}


def list_auto_changes(conn: sqlite3.Connection, since: str, actor: str, user: Optional["CurrentUser"] = None) -> list[dict]:
    """監査ログから、自動で行われた変更を 1 件ずつに分けて返す（新しい順）。

    kind: stored（保存）/ updated（key での上書き）/ superseded（置き換えで廃止。memory_id が古い記憶、related_id が新しい記憶）/
    deprecated（廃止）/ flagged（要確認の印）。change_id は「監査ログの ID:番号」で、監査の結果の記録に使う。
    """
    rows = conn.execute("""
        SELECT id, action, resource_id, details, created_at FROM audit_logs
        WHERE created_at >= ? AND json_extract(details, '$.actor') = ?
        ORDER BY created_at DESC
    """, (since, actor)).fetchall()
    changes = []
    for r in rows:
        d = json.loads(r["details"] or "{}")
        items: list[tuple[str, Optional[str], Optional[str]]] = []
        if r["action"] in ("store_memory", "upsert_memory"):
            items.append(("stored" if r["action"] == "store_memory" else "updated", r["resource_id"], None))
            items += [("superseded", old, r["resource_id"]) for old in (d.get("superseded") or [])]
        elif r["action"] == "update_memory":
            items.append(("updated", r["resource_id"], None))
        elif r["action"] == "deprecate_memory":
            items.append(("deprecated", r["resource_id"], None))
        elif r["action"] == "memory_feedback" and d.get("flagged"):
            items.append(("flagged", r["resource_id"], None))
        elif r["action"] == "batch":
            ops = d.get("operations", [])
            for op in ops:
                kind = {"store": "stored", "update": "updated", "deprecate": "deprecated"}.get(op.get("op"))
                if kind:
                    items.append((kind, op.get("id"), None))
            # まとめて保存での置き換えは、どの新しい記憶が置き換えたかを記憶の superseded_by から引く
            for old in d.get("superseded") or []:
                row = conn.execute("SELECT superseded_by FROM memories WHERE id = ?", (old,)).fetchone()
                items.append(("superseded", old, row["superseded_by"] if row else None))
        for n, (kind, mid, related) in enumerate(items):
            scope_row = conn.execute("SELECT scope, scope_id FROM memories WHERE id = ?", (mid,)).fetchone() if mid else None
            # 読めない記憶（他のプロジェクトなど）の変更は出さない。消えた記憶の変更は管理者にだけ出す
            if not (can_read_memory(user, scope_row) if scope_row else (user is None or user.is_admin)):
                continue
            scope = scope_row["scope"] if scope_row else None
            # 監査で数える種類: 全体共有（global）への保存・上書きは global_stored として分ける。global は全プロジェクトの作業に
            # 注入されるので、誤りの影響が最も大きく、抜き取りの監査の既定の対象にする
            audit_kind = "global_stored" if kind in ("stored", "updated") and scope == "global" else kind
            changes.append({"change_id": f"{r['id']}:{n}", "kind": kind, "audit_kind": audit_kind, "scope": scope,
                            "memory_id": mid, "related_id": related, "at": r["created_at"]})
    return changes


@app.get("/auto-changes")
async def auto_changes(
    since: str = Query(..., description="この時刻（ISO 8601）以降の変更"),
    actor: str = Query("auto-summary"),
    kind: Optional[str] = Query(None, description="stored / updated / superseded / deprecated / flagged / global_stored（カンマ区切り）"),
    limit: int = Query(50, ge=1, le=500),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """自動で行われた変更の一覧（新しい順）。各変更に、監査の結果があれば audit を付ける"""
    validate_expires_at(since)
    kinds = {k.strip() for k in kind.split(",")} if kind else None
    with get_db() as conn:
        changes = [c for c in list_auto_changes(conn, since, actor, current_user)
                   if not kinds or c["kind"] in kinds or c["audit_kind"] in kinds][:limit]
        for c in changes:
            a = conn.execute("SELECT verdict, note FROM auto_change_audits WHERE change_id = ?", (c["change_id"],)).fetchone()
            c["audit"] = dict(a) if a else None
    return {"changes": changes, "count": len(changes)}


@app.get("/auto-changes/sample")
async def auto_changes_sample(
    since: str = Query(...),
    actor: str = Query("auto-summary"),
    kind: str = Query("superseded,flagged,global_stored",
                      description="抜き取る変更の種類（カンマ区切り。既定は人が確かめる価値の高い置き換え・印付け・全体共有への保存）"),
    n: int = Query(5, ge=1, le=50),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """まだ監査していない自動の変更を無作為に n 件取り出し、関係する記憶の中身を付けて返す（抜き取りの監査用）"""
    import random
    validate_expires_at(since)
    kinds = {k.strip() for k in kind.split(",")}
    with get_db() as conn:
        audited = {r[0] for r in conn.execute("SELECT change_id FROM auto_change_audits").fetchall()}
        pool = [c for c in list_auto_changes(conn, since, actor, current_user) if c["audit_kind"] in kinds and c["change_id"] not in audited]
        picked = random.sample(pool, min(n, len(pool)))
        for c in picked:
            for key in ("memory_id", "related_id"):
                if c.get(key):
                    row = conn.execute("SELECT * FROM memories WHERE id = ?", (c[key],)).fetchone()
                    c[key.replace("_id", "")] = row_to_memory(row).model_dump() if row and can_read_memory(current_user, row) else None
    return {"changes": picked, "count": len(picked), "remaining_unaudited": len(pool) - len(picked)}


class AuditRequest(BaseModel):
    change_id: str = Field(..., max_length=64)
    verdict: str = Field(..., pattern="^(correct|wrong)$", description="correct（自動の変更は正しかった）/ wrong（誤りだった）")
    note: Optional[str] = Field(None, max_length=500)


@app.post("/auto-changes/audit")
async def audit_auto_change(
    body: AuditRequest,
    actor: str = Query("auto-summary"),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """抜き取り監査の結果を記録する（同じ変更をもう一度記録すると上書き）"""
    with get_db() as conn:
        audit_id = body.change_id.split(":")[0]
        if not conn.execute("SELECT 1 FROM audit_logs WHERE id = ?", (audit_id,)).fetchone():
            raise HTTPException(status_code=404, detail="change not found")
        change = next((c for c in list_auto_changes(conn, "0000", actor, current_user) if c["change_id"] == body.change_id), None)
        if not change:
            raise HTTPException(status_code=404, detail="change not found")
        conn.execute("""
            INSERT OR REPLACE INTO auto_change_audits (change_id, kind, verdict, note, audited_by, audited_at)
            VALUES (?, ?, ?, ?, ?, ?)
        """, (body.change_id, change["audit_kind"], body.verdict, body.note,
              current_user.user_id if current_user else None, datetime.utcnow().isoformat()))
        conn.commit()
    return {"change_id": body.change_id, "kind": change["audit_kind"], "verdict": body.verdict}


@app.get("/auto-changes/audit-stats")
async def audit_stats(
    since: str = Query("0000", description="この時刻以降に監査した結果を数える"),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """抜き取り監査の集計。種類ごとの件数と誤りの率（自動化の範囲を広げる・絞る判断に使う）"""
    with get_db() as conn:
        rows = conn.execute("""
            SELECT kind, verdict, COUNT(*) AS n FROM auto_change_audits WHERE audited_at >= ? GROUP BY kind, verdict
        """, (since,)).fetchall()
    by_kind: dict[str, dict] = {}
    for r in rows:
        k = by_kind.setdefault(r["kind"] or "unknown", {"correct": 0, "wrong": 0})
        k[r["verdict"]] = r["n"]
    for k in by_kind.values():
        total = k["correct"] + k["wrong"]
        k["error_rate"] = round(k["wrong"] / total, 3) if total else None
    correct = sum(k["correct"] for k in by_kind.values())
    wrong = sum(k["wrong"] for k in by_kind.values())
    return {"audited": correct + wrong, "correct": correct, "wrong": wrong,
            "error_rate": round(wrong / (correct + wrong), 3) if correct + wrong else None, "by_kind": by_kind}


@app.get("/memory/{memory_id}/revisions")
async def get_memory_revisions(
    memory_id: str,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """記憶の以前の版を古い順に返す（今の版は含めない。今の版は GET /memory/{id}）"""
    with get_db() as conn:
        row = fetch_readable_memory(conn, current_user, memory_id, "id, revision")
        revisions = []
        for r in conn.execute(
            "SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY revision", (memory_id,)
        ).fetchall():
            revisions.append({
                "revision": r["revision"],
                "content": r["content"],
                "summary": r["summary"],
                "category": r["category"],
                "tags": json.loads(r["tags"]) if r["tags"] else [],
                "importance": r["importance"],
                "metadata": json.loads(r["metadata"] or "{}"),
                "expires_at": r["expires_at"],
                "provisional": bool(r["provisional"]),
                "source_ref": r["source_ref"],
                "changed_by": r["changed_by"],
                "changed_at": r["changed_at"],
            })
    return {"memory_id": memory_id, "current_revision": row["revision"] or 1, "revisions": revisions}


@app.patch("/memory/{memory_id}")
async def update_memory(
    memory_id: str,
    update: MemoryUpdate,
    request: Request,
    x_isac_actor: Optional[str] = Header(None),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """記憶のコンテンツ、タグ、カテゴリ、重要度を更新"""
    # イミュータブルフィールドの検出（scope/scope_id/type は変更不可）
    warnings: list[str] = []
    try:
        raw_body = await request.json()
        immutable_fields = {"scope", "scope_id", "type", "source", "session_id"}
        sent_immutable = immutable_fields & set(raw_body.keys())
        if sent_immutable:
            warnings.append(
                "scope, scope_id, type, source, session_id は変更できません（送信されたフィールドは無視されました）"
            )
    except Exception:
        pass  # JSONパースに失敗した場合は無視（Pydantic側でバリデーションされる）

    with get_db() as conn:
        # 記憶を取得
        cursor = conn.execute("SELECT * FROM memories WHERE id = ?", (memory_id,))
        row = cursor.fetchone()

        # 読めない記憶（メンバーでないプロジェクトなど）は、存在しない記憶と同じ 404 にする（あることを知らせない）
        if not row or not can_read_memory(current_user, row):
            raise HTTPException(status_code=404, detail="Memory not found")

        # 作成者または管理者のみ編集可能
        if current_user and not current_user.is_admin:
            if row["created_by"] != current_user.user_id:
                raise HTTPException(status_code=403, detail="Cannot edit others' memories")

        # 更新内容を構築
        updates = []
        params = []

        # コンテンツの更新
        if update.content is not None:
            validate_content_not_empty(update.content)
            validate_content_length(update.content)
            updates.append("content = ?")
            params.append(update.content)

        # カテゴリの更新
        if update.category is not None:
            updates.append("category = ?")
            params.append(update.category.value)

        # 重要度の更新
        if update.importance is not None:
            updates.append("importance = ?")
            params.append(update.importance)

        # 要約の更新
        if update.summary is not None:
            updates.append("summary_source = 'writer'")
            updates.append("summary = ?")
            params.append(update.summary)

        # タグの処理
        current_tags = json.loads(row["tags"]) if row["tags"] else []
        new_tags = None

        if update.tags is not None:
            # タグを完全に置き換え
            new_tags = list(set(t.lower().strip() for t in update.tags if t.strip()))
        else:
            # 追加/削除の処理
            if update.add_tags:
                current_tags.extend(t.lower().strip() for t in update.add_tags if t.strip())
                new_tags = list(set(current_tags))
            if update.remove_tags:
                remove_set = set(t.lower().strip() for t in update.remove_tags)
                if new_tags is None:
                    new_tags = current_tags
                new_tags = [t for t in new_tags if t not in remove_set]

        if new_tags is not None:
            # タグ数制限（最大10個）
            new_tags = new_tags[:10]
            updates.append("tags = ?")
            params.append(json.dumps(new_tags))

        # メタデータの更新（既存のメタデータにマージ）。更新できるのは PATCH_METADATA_KEYS だけ
        # （owner などの保護フィールドの上書きを防ぐ）。それ以外のキーは反映せず、ignored_fields と warnings で知らせる
        # （以前は黙って無視して 200 を返し、呼び出し側が成功と誤認していた）
        ignored_fields: list[str] = []
        if update.metadata is not None:
            current_metadata = json.loads(row["metadata"] or "{}")
            accepted = {k: v for k, v in update.metadata.items() if k in PATCH_METADATA_KEYS}
            ignored_fields = sorted(f"metadata.{k}" for k in update.metadata if k not in PATCH_METADATA_KEYS)
            # type 別の値の検証（例: todo の status は pending / done だけ）。不正な値を黙って保存しない
            enum = TYPE_METADATA_SCHEMA.get(row["type"], {}).get("enum", {})
            for key, allowed in enum.items():
                if key in accepted and accepted[key] not in allowed:
                    raise HTTPException(status_code=422, detail=f"metadata.{key} は {', '.join(allowed)} のどれか（受け取った値: {accepted[key]!r}）")
            if accepted:
                current_metadata.update(accepted)
                updates.append("metadata = ?")
                params.append(json.dumps(current_metadata))
            if ignored_fields:
                warnings.append(
                    f"更新できない metadata のキーは反映していない: {', '.join(ignored_fields)}"
                    f"（PATCH で更新できるのは {', '.join(sorted(PATCH_METADATA_KEYS))} だけ。owner は保存時に決まり、変えられない）"
                )
            # todo の期限は状態に合わせる: 完了にしたらその時点から数え、未完了に戻したら外す
            if row["type"] == "todo" and "status" in accepted:
                updates.append("expires_at = ?")
                params.append(default_expires_at("todo", current_metadata))

        # 暫定・確定と、根拠の場所
        if update.provisional is not None:
            updates.append("provisional = ?")
            params.append(1 if update.provisional else 0)
        if update.source_ref is not None:
            updates.append("source_ref = ?")
            params.append(update.source_ref)
        # 「要確認」の印: null を明示して送ると外す。値を送ると付ける
        if "review_flag" in update.model_fields_set:
            if update.review_flag:
                updates += ["review_flag = ?", "review_reason = ?", "review_flagged_at = ?"]
                params += [update.review_flag, update.review_reason, datetime.utcnow().isoformat()]
            else:
                # 確認して問題なかった。確認した時刻を残し、1 年たつまでは経過年数による印を付け直さない
                updates += ["review_flag = NULL", "review_reason = NULL", "review_flagged_at = NULL", "review_checked_at = ?"]
                params.append(datetime.utcnow().isoformat())

        if not updates:
            if ignored_fields:
                # 送られたものが全部反映できないキーだった。成功を装わない
                raise HTTPException(status_code=400, detail={
                    "message": "No updates provided（送られた metadata のキーはどれも更新できない）",
                    "ignored_fields": ignored_fields,
                    "updatable_metadata_keys": sorted(PATCH_METADATA_KEYS),
                })
            raise HTTPException(status_code=400, detail="No updates provided")

        # 変える前の版を履歴に残し、版の番号を 1 増やす（同じトランザクションで行う）
        next_revision = save_revision_tx(conn, row, current_user.user_id if current_user else None)
        updates.append("revision = ?")
        params.append(next_revision)

        # 更新実行
        params.append(memory_id)
        sql = f"UPDATE memories SET {', '.join(updates)} WHERE id = ?"
        conn.execute(sql, params)
        conn.commit()

        # 更新後の記憶を取得
        cursor = conn.execute("SELECT * FROM memories WHERE id = ?", (memory_id,))
        updated_row = cursor.fetchone()

        log_audit(
            user_id=current_user.user_id if current_user else None,
            action="update_memory",
            resource_type="memory",
            resource_id=memory_id,
            details={"actor": actor_of(x_isac_actor), "updates": updates}
        )

        response = {
            "id": memory_id,
            "message": "Memory updated",
            "category": updated_row["category"],
            "tags": json.loads(updated_row["tags"]) if updated_row["tags"] else [],
            "importance": updated_row["importance"],
            "revision": updated_row["revision"],
            "provisional": bool(updated_row["provisional"]),
        }
        if ignored_fields:
            response["ignored_fields"] = ignored_fields
        if warnings:
            response["warnings"] = warnings
        return response


@app.delete("/memory/{memory_id}")
async def delete_memory(
    memory_id: str,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """記憶を削除"""
    with get_db() as conn:
        # 記憶を取得して権限チェック
        cursor = conn.execute("SELECT * FROM memories WHERE id = ?", (memory_id,))
        row = cursor.fetchone()

        # 読めない記憶（メンバーでないプロジェクトなど）は、存在しない記憶と同じ 404 にする（あることを知らせない）
        if not row or not can_read_memory(current_user, row):
            raise HTTPException(status_code=404, detail="Memory not found")

        # 作成者または管理者のみ削除可能
        if current_user and not current_user.is_admin:
            if row["created_by"] != current_user.user_id:
                raise HTTPException(status_code=403, detail="Cannot delete others' memories")

        conn.execute("DELETE FROM memories WHERE id = ?", (memory_id,))
        conn.execute("DELETE FROM memory_revisions WHERE memory_id = ?", (memory_id,))
        conn.commit()

        log_audit(
            user_id=current_user.user_id if current_user else None,
            action="delete_memory",
            resource_type="memory",
            resource_id=memory_id
        )

        return {"message": "Memory deleted", "id": memory_id}


class DeprecateRequest(BaseModel):
    """記憶の廃止/復元リクエスト"""
    deprecated: bool = Field(..., description="廃止する場合はTrue、復元する場合はFalse")
    superseded_by: Optional[str] = Field(None, description="後継の記憶ID（廃止時のみ）")


@app.patch("/memory/{memory_id}/deprecate")
async def deprecate_memory(
    memory_id: str,
    request: DeprecateRequest,
    x_isac_actor: Optional[str] = Header(None),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """記憶を廃止または復元"""
    with get_db() as conn:
        # 記憶を取得
        cursor = conn.execute("SELECT * FROM memories WHERE id = ?", (memory_id,))
        row = cursor.fetchone()

        # 読めない記憶（メンバーでないプロジェクトなど）は、存在しない記憶と同じ 404 にする（あることを知らせない）
        if not row or not can_read_memory(current_user, row):
            raise HTTPException(status_code=404, detail="Memory not found")

        # 作成者または管理者のみ操作可能
        if current_user and not current_user.is_admin:
            if row["created_by"] != current_user.user_id:
                raise HTTPException(status_code=403, detail="Cannot modify others' memories")

        # 廃止/復元を実行
        if request.deprecated:
            # superseded_by が指定されている場合、存在確認
            if request.superseded_by:
                cursor = conn.execute("SELECT id FROM memories WHERE id = ?", (request.superseded_by,))
                if not cursor.fetchone():
                    raise HTTPException(status_code=400, detail="Superseding memory not found")

            conn.execute("""
                UPDATE memories
                SET deprecated = TRUE, superseded_by = ?
                WHERE id = ?
            """, (request.superseded_by, memory_id))
            action = "deprecate_memory"
            message = "Memory deprecated"
        else:
            try:
                conn.execute("""
                    UPDATE memories
                    SET deprecated = FALSE, superseded_by = NULL
                    WHERE id = ?
                """, (memory_id,))
            except sqlite3.IntegrityError:
                # 同じ key の有効な記憶がすでにある（key は有効な記憶の間で一意）
                raise HTTPException(status_code=409, detail="同じ key の有効な記憶があるため復元できない。先にそちらを廃止すること")
            action = "restore_memory"
            message = "Memory restored"

        conn.commit()

        log_audit(
            user_id=current_user.user_id if current_user else None,
            action=action,
            resource_type="memory",
            resource_id=memory_id,
            details={"actor": actor_of(x_isac_actor), "superseded_by": request.superseded_by} if request.deprecated else None
        )

        return {
            "id": memory_id,
            "message": message,
            "deprecated": request.deprecated,
            "superseded_by": request.superseded_by if request.deprecated else None
        }


# ============================================================
# API エンドポイント: チーム管理
# ============================================================

@app.post("/admin/teams")
async def create_team(
    team: TeamCreate,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """チームを作成（管理者のみ）"""
    if current_user and not current_user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")

    with get_db() as conn:
        try:
            conn.execute("""
                INSERT INTO teams (id, name, created_at)
                VALUES (?, ?, ?)
            """, (team.id, team.name, datetime.utcnow().isoformat()))
            conn.commit()
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="Team already exists")

    log_audit(
        user_id=current_user.user_id if current_user else None,
        action="create_team",
        resource_type="team",
        resource_id=team.id
    )

    return {"message": "Team created", "team_id": team.id}


@app.get("/admin/teams")
async def list_teams(
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """チーム一覧（管理者のみ）"""
    if current_user and not current_user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")

    with get_db() as conn:
        cursor = conn.execute("SELECT * FROM teams ORDER BY created_at DESC")
        teams = [dict(row) for row in cursor.fetchall()]

    return {"teams": teams}


# ============================================================
# API エンドポイント: ユーザー管理
# ============================================================

@app.post("/admin/users")
async def create_user(
    user: UserCreate,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """ユーザーを作成してAPIキーを発行（管理者のみ）"""
    if current_user and not current_user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")

    api_key = generate_api_key()
    api_key_hash = hash_api_key(api_key)

    with get_db() as conn:
        try:
            conn.execute("""
                INSERT INTO users (id, team_id, api_key_hash, role, created_at)
                VALUES (?, ?, ?, ?, ?)
            """, (user.id, user.team_id, api_key_hash, user.role.value, datetime.utcnow().isoformat()))
            conn.commit()
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="User already exists")

    log_audit(
        user_id=current_user.user_id if current_user else None,
        action="create_user",
        resource_type="user",
        resource_id=user.id
    )

    return {
        "message": "User created",
        "user_id": user.id,
        "api_key": api_key,  # 一度だけ表示
        "warning": "Save this API key - it cannot be retrieved later"
    }


@app.get("/admin/users")
async def list_users(
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """ユーザー一覧（管理者のみ）"""
    if current_user and not current_user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")

    with get_db() as conn:
        cursor = conn.execute("""
            SELECT id, team_id, role, created_at, last_accessed_at
            FROM users ORDER BY created_at DESC
        """)
        users = [dict(row) for row in cursor.fetchall()]

    return {"users": users}


@app.post("/admin/users/{user_id}/regenerate-key")
async def regenerate_api_key(
    user_id: str,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """APIキーを再生成（管理者のみ）"""
    if current_user and not current_user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")

    api_key = generate_api_key()
    api_key_hash = hash_api_key(api_key)

    with get_db() as conn:
        cursor = conn.execute(
            "UPDATE users SET api_key_hash = ? WHERE id = ?",
            (api_key_hash, user_id)
        )
        conn.commit()

        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="User not found")

    log_audit(
        user_id=current_user.user_id if current_user else None,
        action="regenerate_api_key",
        resource_type="user",
        resource_id=user_id
    )

    return {
        "message": "API key regenerated",
        "user_id": user_id,
        "api_key": api_key,
        "warning": "Save this API key - it cannot be retrieved later"
    }


# ============================================================
# API エンドポイント: プロジェクトメンバー管理
# ============================================================

@app.post("/projects/{project_id}/members")
async def add_project_member(
    project_id: str,
    member: ProjectMemberAdd,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """プロジェクトにメンバーを追加"""
    # 管理者またはプロジェクト管理者のみ
    if current_user and not current_user.is_admin:
        current_user.load_project_roles()
        if current_user._project_roles.get(project_id) != "admin":
            raise HTTPException(status_code=403, detail="Project admin access required")

    with get_db() as conn:
        try:
            conn.execute("""
                INSERT INTO project_members (project_id, user_id, role, created_at)
                VALUES (?, ?, ?, ?)
            """, (project_id, member.user_id, member.role.value, datetime.utcnow().isoformat()))
            conn.commit()
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="Member already exists")

    return {"message": "Member added", "project_id": project_id, "user_id": member.user_id}


@app.get("/projects/{project_id}/members")
async def list_project_members(
    project_id: str,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """プロジェクトのメンバー一覧"""
    if current_user and not current_user.can_access_project(project_id):
        raise HTTPException(status_code=403, detail="No access to this project")

    with get_db() as conn:
        cursor = conn.execute("""
            SELECT pm.user_id, pm.role, pm.created_at, u.team_id
            FROM project_members pm
            JOIN users u ON pm.user_id = u.id
            WHERE pm.project_id = ?
        """, (project_id,))
        members = [dict(row) for row in cursor.fetchall()]

    return {"project_id": project_id, "members": members}


# ============================================================
# API エンドポイント: プロジェクト一覧
# ============================================================

class ProjectInfo(BaseModel):
    """プロジェクト情報"""
    project_id: str
    memory_count: int
    decision_count: int
    last_activity: Optional[str]


# ============================================================
# API エンドポイント: カテゴリ・タグ
# ============================================================

@app.get("/categories")
async def list_categories():
    """利用可能なカテゴリ一覧を取得"""
    return {
        "categories": CATEGORIES,
        "descriptions": {
            "backend": "サーバーサイド開発",
            "frontend": "クライアントサイド開発",
            "infra": "インフラ・DevOps",
            "security": "セキュリティ",
            "database": "データベース",
            "api": "API設計",
            "ui": "UI/UX",
            "test": "テスト",
            "docs": "ドキュメント",
            "architecture": "アーキテクチャ設計",
            "github": "GitHub運用（Issue、PR、ラベル等）",
            "other": "その他"
        }
    }


@app.get("/tags/{scope_id}")
async def list_tags(
    scope_id: str,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """プロジェクト/チームで使用されているタグ一覧を取得（読める記憶だけを数える）"""
    scope_sql, scope_params = readable_scope_filter(current_user)
    with get_db() as conn:
        cursor = conn.execute(f"""
            SELECT tags FROM memories
            WHERE scope_id = ? AND tags IS NOT NULL {scope_sql}
        """, [scope_id] + scope_params)

        all_tags: dict[str, int] = {}
        for row in cursor.fetchall():
            tags = json.loads(row["tags"] or "[]")
            for tag in tags:
                all_tags[tag] = all_tags.get(tag, 0) + 1

        # 使用頻度順にソート
        sorted_tags = sorted(all_tags.items(), key=lambda x: x[1], reverse=True)

        return {
            "scope_id": scope_id,
            "tags": [{"tag": t, "count": c} for t, c in sorted_tags],
            "total": len(sorted_tags)
        }


@app.get("/my/todos")
async def get_my_todos(
    project_id: str = Query(..., description="プロジェクトID（.isac.yamlのproject_id）"),
    owner: str = Query(..., description="オーナー（git config user.emailの値）"),
    status: str = Query("pending", description="ステータスフィルタ: pending（未完了）, done（完了）, all（全て）"),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """
    個人のTODOリストを取得

    個人タスク管理機能（/isac-todo）で使用するエンドポイント。
    指定されたプロジェクトとオーナーに紐づくTODOを取得する。

    - **project_id**: プロジェクト識別子
    - **owner**: タスクのオーナー（メールアドレス形式推奨）
    - **status**: pending/done/all でフィルタ

    Returns:
        project_id, owner, todos（リスト）, count
    """
    require_project_access(current_user, project_id)
    now = datetime.utcnow().isoformat()

    with get_db() as conn:
        # SQL側でowner/statusをフィルタ（パフォーマンス改善）
        sql = """
            SELECT * FROM memories
            WHERE scope = 'project'
            AND scope_id = ?
            AND type = 'todo'
            AND json_extract(metadata, '$.owner') = ?
            AND (expires_at IS NULL OR expires_at > ?)
            AND (deprecated IS NULL OR deprecated = FALSE)
        """
        params: list = [project_id, owner, now]

        # statusフィルタ（all以外の場合）
        if status != "all":
            sql += " AND json_extract(metadata, '$.status') = ?"
            params.append(status)

        sql += " ORDER BY created_at DESC"

        cursor = conn.execute(sql, params)
        all_todos = [row_to_memory(row) for row in cursor.fetchall()]

        return {
            "project_id": project_id,
            "owner": owner,
            "todos": all_todos,
            "count": len(all_todos)
        }


@app.get("/projects", response_model=list[ProjectInfo])
async def list_projects(
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """登録されているプロジェクト一覧を取得"""
    with get_db() as conn:
        cursor = conn.execute("""
            SELECT
                scope_id as project_id,
                COUNT(*) as memory_count,
                SUM(CASE WHEN type = 'decision' THEN 1 ELSE 0 END) as decision_count,
                MAX(created_at) as last_activity
            FROM memories
            WHERE scope = 'project' AND scope_id IS NOT NULL
            GROUP BY scope_id
            ORDER BY last_activity DESC
        """)

        projects = []
        for row in cursor.fetchall():
            # 認証が有効な場合、アクセス権があるプロジェクトのみ返す
            if current_user and not current_user.can_access_project(row["project_id"]):
                continue
            projects.append(ProjectInfo(
                project_id=row["project_id"],
                memory_count=row["memory_count"],
                decision_count=row["decision_count"],
                last_activity=row["last_activity"]
            ))

        return projects


@app.get("/projects/suggest")
async def suggest_project(
    name: str = Query(..., description="入力されたプロジェクト名"),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """類似プロジェクト名を提案（Typoチェック用）"""
    with get_db() as conn:
        cursor = conn.execute("""
            SELECT DISTINCT scope_id as project_id
            FROM memories
            WHERE scope = 'project' AND scope_id IS NOT NULL
        """)

        existing_projects = [row["project_id"] for row in cursor.fetchall()]
    # 管理者でなければ、メンバーのプロジェクトの名前だけを比べる（他のプロジェクトの名前を知らせない）
    if current_user is not None and not current_user.is_admin:
        member_of = set(current_user.project_ids())
        existing_projects = [p for p in existing_projects if p in member_of]

    # 完全一致チェック
    if name in existing_projects:
        return {
            "exact_match": True,
            "project_id": name,
            "suggestions": []
        }

    # 類似度計算（レーベンシュタイン距離の簡易版）
    def similarity(a: str, b: str) -> float:
        a, b = a.lower(), b.lower()
        if a == b:
            return 1.0
        # 前方一致
        if a.startswith(b) or b.startswith(a):
            return 0.8
        # 含まれている
        if a in b or b in a:
            return 0.6
        # 編集距離ベースの類似度
        len_a, len_b = len(a), len(b)
        if abs(len_a - len_b) > max(len_a, len_b) * 0.5:
            return 0.0
        # 共通文字数
        common = sum(1 for c in a if c in b)
        return common / max(len_a, len_b)

    # 類似プロジェクトを検索
    suggestions = []
    for project in existing_projects:
        score = similarity(name, project)
        if score >= 0.4:  # 閾値
            suggestions.append({
                "project_id": project,
                "similarity": round(score, 2)
            })

    # スコア順にソート
    suggestions.sort(key=lambda x: x["similarity"], reverse=True)

    return {
        "exact_match": False,
        "input": name,
        "suggestions": suggestions[:5]  # 上位5件
    }


# ============================================================
# API エンドポイント: 統計・管理
# ============================================================

@app.get("/stats/{project_id}")
async def get_stats(
    project_id: str,
    include_deprecated: bool = Query(False, description="廃止済み記憶を含めるか"),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """プロジェクトの統計情報"""
    require_project_access(current_user, project_id)
    # deprecated フィルタ条件
    deprecated_filter = "" if include_deprecated else "AND (deprecated IS NULL OR deprecated = FALSE)"

    with get_db() as conn:
        cursor = conn.execute(f"""
            SELECT
                scope,
                type,
                COUNT(*) as count,
                AVG(importance) as avg_importance
            FROM memories
            WHERE (scope_id = ? OR scope = 'global')
            {deprecated_filter}
            GROUP BY scope, type
        """, (project_id,))

        stats = {}
        for row in cursor.fetchall():
            key = f"{row['scope']}/{row['type']}"
            stats[key] = {
                "count": row["count"],
                "avg_importance": round(row["avg_importance"], 2) if row["avg_importance"] else 0
            }

        # 合計と種類ごとの件数（stats と同じ範囲 = このプロジェクトの記憶 + 全体共有の記憶）。
        # stats のキー（"scope/type"）を呼び出し側が足し合わせなくて済むようにする
        by_type: dict[str, int] = {}
        by_scope: dict[str, int] = {}
        for key, value in stats.items():
            scope_name, type_name = key.split("/", 1)
            by_type[type_name] = by_type.get(type_name, 0) + value["count"]
            by_scope[scope_name] = by_scope.get(scope_name, 0) + value["count"]

        return {
            "project_id": project_id,
            "stats": stats,
            "total_memories": sum(by_type.values()),
            "by_type": by_type,
            "by_scope": by_scope,
        }


@app.get("/admin/audit-logs")
async def get_audit_logs(
    limit: int = Query(100, le=1000),
    user_id: Optional[str] = Query(None),
    action: Optional[str] = Query(None),
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """監査ログを取得（管理者のみ）"""
    if current_user and not current_user.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")

    with get_db() as conn:
        sql = "SELECT * FROM audit_logs WHERE 1=1"
        params: list = []

        if user_id:
            sql += " AND user_id = ?"
            params.append(user_id)

        if action:
            sql += " AND action = ?"
            params.append(action)

        sql += " ORDER BY created_at DESC LIMIT ?"
        params.append(limit)

        cursor = conn.execute(sql, params)
        logs = []
        for row in cursor.fetchall():
            log = dict(row)
            if log.get("details"):
                log["details"] = json.loads(log["details"])
            logs.append(log)

        return {"logs": logs, "count": len(logs)}


@app.post("/cleanup")
async def cleanup_expired(
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """期限切れの記憶を削除（管理者のみ。全プロジェクトの記憶を消すため）"""
    require_admin_user(current_user)
    with get_db() as conn:
        now = datetime.utcnow().isoformat()
        cursor = conn.execute("""
            DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at < ?
        """, (now,))
        conn.commit()

        log_audit(
            user_id=current_user.user_id if current_user else None,
            action="cleanup_expired",
            details={"deleted_count": cursor.rowcount}
        )

        return {"deleted": cursor.rowcount}


@app.get("/export/{project_id}")
async def export_memories(
    project_id: str,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """プロジェクトの記憶をエクスポート"""
    if current_user and not current_user.can_access_project(project_id):
        raise HTTPException(status_code=403, detail="No access to this project")

    with get_db() as conn:
        cursor = conn.execute("""
            SELECT * FROM memories
            WHERE scope_id = ? OR scope = 'global'
        """, (project_id,))

        memories = []
        for row in cursor.fetchall():
            memories.append({
                "id": row["id"],
                "scope": row["scope"],
                "scope_id": row["scope_id"],
                "type": row["type"],
                "content": row["content"],
                "summary": row["summary"],
                "importance": row["importance"],
                "metadata": json.loads(row["metadata"] or "{}"),
                "category": row["category"] if "category" in row.keys() else None,
                "tags": json.loads(row["tags"] or "[]") if "tags" in row.keys() else [],
                "created_by": row["created_by"],
                "created_at": row["created_at"]
            })

        return {"project_id": project_id, "memories": memories, "count": len(memories)}


@app.post("/import")
async def import_memories(
    data: dict,
    current_user: Optional[CurrentUser] = Depends(get_current_user)
):
    """記憶をインポート（管理者のみ。ID・作成者・スコープを指定して書き込め、既存の記憶を上書きできるため）"""
    require_admin_user(current_user)
    memories = data.get("memories", [])

    imported = 0
    user_id = current_user.user_id if current_user else None

    with get_db() as conn:
        for m in memories:
            try:
                memory_id = m.get("id", generate_id())
                now = datetime.utcnow().isoformat()
                scope = m.get("scope", "project")
                expires_at = default_expires_at(m.get("type", "work"), m.get("metadata") if isinstance(m.get("metadata"), dict) else None)

                # タグはリストまたはJSON文字列として受け取る
                tags = m.get("tags", [])
                if isinstance(tags, str):
                    tags = json.loads(tags)

                conn.execute("""
                    INSERT OR REPLACE INTO memories
                    (id, scope, scope_id, type, content, summary, importance, metadata, category, tags, created_by, created_at, expires_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (
                    memory_id,
                    scope,
                    m.get("scope_id"),
                    m.get("type", "work"),
                    m.get("content", ""),
                    m.get("summary"),
                    m.get("importance", 0.5),
                    json.dumps(m.get("metadata", {})),
                    m.get("category"),
                    json.dumps(tags),
                    m.get("created_by", user_id),
                    m.get("created_at", now),
                    expires_at
                ))
                imported += 1
            except Exception:
                continue

        conn.commit()

    log_audit(
        user_id=user_id,
        action="import_memories",
        details={"imported_count": imported}
    )

    return {"imported": imported}


# ============================================================
# メイン
# ============================================================

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
