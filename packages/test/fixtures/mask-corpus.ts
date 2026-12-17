// マスクの試験で使う合成の入力。秘密の検査に当たらないよう、接頭辞と本体を分けてつなぐ。
// ここの値はすべて作り物で、実在のトークンではない。

export const MASK_PATTERN_COUNT = 38;

export type Sample = { id: string; name: string; match: string; secret: string };

// 本体（どれも 12 文字以上で、互いに、また他の文に現れない並び）
const B36 = "Qk7Zr2Wm9Xp4Lt8Nv3Hc6Bj1Fd5Gs0YeAu7Mz"; // 38 文字
const B36A = "Vn8Tq3Ld6Rk1Ws9Cx4Mp7Zb2Hg5Jf0YaEo4U"; // 37 文字
const B36B = "Pm2Xc7Vb9Nk4Qz1Ws6Ed8Rf3Tg5Yh0UjIkOl"; // 37 文字
const B36C = "Ld9Gk3Fj8Hs2Aa6Qp1Wo4Ei7Ru0Tz5YxCvBn"; // 37 文字

const j = (...parts: string[]): string => parts.join("");

const jwtHeader = j("eyJ", "hbGciOiJIUzI1NiJ9");
const jwtPayload = j("eyJ", "zdWIiOiJxN3phUjl4In0");
const jwtSig = "Sg7Qx2Lm9Kp4Rt6Wv8Yz1Ab3";

const pemBegin = (kind = ""): string => j("-----BEGIN ", kind, "PRIVATE ", "KEY-----");
const pemEnd = (kind = ""): string => j("-----END ", kind, "PRIVATE ", "KEY-----");

function s(id: string, name: string, match: string, secret: string): Sample {
  return { id, name, match, secret };
}

/** 定義 1 件につき 1 件で、定義と同じ順。 */
export const SAMPLES: ReadonlyArray<Sample> = (() => {
  const v = (tag: string): string => j("Zq", tag, "8xKv3Nt7Rw2Lm");
  const out: Sample[] = [];
  out.push(s("api_key", "api_key", j("api_", "key=", v("Ak")), v("Ak")));
  out.push(s("api_token", "api_token", j("api_", "token=", v("At")), v("At")));
  out.push(s("access_token", "access_token", j("access_", "token=", v("Ac")), v("Ac")));
  out.push(s("secret_key", "secret_key", j("secret_", "key=", v("Sk")), v("Sk")));
  out.push(s("auth_token", "auth_token", j("auth_", "token=", v("Au")), v("Au")));
  const bearer = v("Br") + "Hj5";
  out.push(s("bearer_token", "bearer_token", j("bear", "er ", bearer), bearer));
  out.push(s("password", "password", j("pass", "word=", v("Pw")), v("Pw")));
  out.push(s("passwd", "passwd", j("pass", "wd=", v("Pd")), v("Pd")));
  const akia = "QW7RT2YP9LK4MN6Z";
  out.push(s("aws_access_key", "aws_access_key", j("AKI", "A", akia), akia));
  const aws = "Kf8Qz2Wm7Xp4Lt9Nv3Hc6Bj1Fd5Gs0YeAu7Mz2Qe";
  out.push(s("aws_secret", "aws_secret", j("aws_secret_", "access_key=", aws), aws));
  const pg = "dbhostZq81XvPg";
  out.push(s("database_url-postgres", "database_url", j("post", "gres://", pg), pg));
  const my = "dbhostZq81XvMy";
  out.push(s("database_url-mysql", "database_url", j("my", "sql://", my), my));
  const mo = "dbhostZq81XvMo";
  out.push(s("database_url-mongodb", "database_url", j("mongo", "db://", mo), mo));
  const pem = "MIIEvQIBADANBgkqZz91Hw8Lr";
  out.push(s("private_key-block", "private_key", pemBegin() + pem + pemEnd(), pem));
  const header = pemBegin("EC ");
  out.push(s("private_key-header", "private_key", header, header));
  out.push(s("jwt", "jwt", `${jwtHeader}.${jwtPayload}.${jwtSig}`, jwtSig));
  const isac = B36 + "Kd9Wn";
  out.push(s("isac_api_key", "isac_api_key", j("isac", "_", isac), isac));
  const ant = "api03-" + v("An") + "Jd6Hs4";
  out.push(s("anthropic_api_key", "anthropic_api_key", j("sk-", "ant-", ant), ant));
  const oa = v("Oa") + "Pz5Fy8Cg";
  out.push(s("openai_api_key", "openai_api_key", j("sk-", "proj-", oa), oa));
  const st = v("St") + "Uw4";
  out.push(s("stripe_key", "stripe_key", j("sk_", "live_", st), st));
  const gk = "Gm4Rt8Xw2Kp6Zc1Vb9Nf3Hq7Js5Ld0AyEoUiTk";
  out.push(s("google_api_key", "google_api_key", j("AI", "za", gk.slice(0, 35)), gk.slice(0, 35)));
  const hook = "TQ7ZR2/BW9XP4/" + v("Sw");
  out.push(s("slack_webhook", "slack_webhook", j("https://hooks.", "slack.com/services/", hook), v("Sw")));
  const cred = v("Ur") + "Wc3";
  out.push(s("url_credentials", "url_credentials", j("redis://", "admin:", cred, "@cache.internal"), cred));
  const c7 = "1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d";
  out.push(s("context7_api_key", "context7_api_key", j("ctx7", "sk-", c7), c7));
  out.push(s("github_token-ghp", "github_token", j("gh", "p_", B36.slice(0, 36)), B36.slice(0, 36)));
  out.push(s("github_token-gho", "github_token", j("gh", "o_", B36A.slice(0, 36)), B36A.slice(0, 36)));
  out.push(s("github_token-ghu", "github_token", j("gh", "u_", B36B.slice(0, 36)), B36B.slice(0, 36)));
  out.push(s("github_token-ghs", "github_token", j("gh", "s_", B36C.slice(0, 36)), B36C.slice(0, 36)));
  const ghr = "Ry5Kd8Wb3Nq1Vf7Xs2Ha9Cm4Jt6Pz0LoIuEw";
  out.push(s("github_token-ghr", "github_token", j("gh", "r_", ghr.slice(0, 36)), ghr.slice(0, 36)));
  const pat = v("Pt") + "Bk3Md9Vx";
  out.push(s("github_token-pat", "github_token", j("github_", "pat_", pat), pat));
  for (const [kind, tag] of [["xoxb", "Xb"], ["xoxp", "Xp"], ["xoxa", "Xa"], ["xoxr", "Xr"]] as const) {
    out.push(s(`slack_token-${kind}`, "slack_token", j(kind, "-", v(tag)), v(tag)));
  }
  out.push(s("notion_token-ntn", "notion_token", j("ntn", "_", v("Nn")), v("Nn")));
  out.push(s("notion_token-secret", "notion_token", j("sec", "ret_", v("Ns")), v("Ns")));
  out.push(s("secret", "secret", j("sec", "ret=", v("Se")), v("Se")));
  out.push(s("credential", "credential", j("creden", "tial=", v("Cr")), v("Cr")));
  return out;
})();

/** パスに使える試料（match に / ・改行・NUL の無い全件）。 */
export const PATH_SAMPLES: ReadonlyArray<Sample> = SAMPLES.filter((x) => !/[/\r\n\0]/.test(x.match));

export type MaskCase = { id: string; text: string };
export type OverlapCase = { id: string; text: string; targets: string[]; residue: "overlap" | "budget" };
export type BoundaryCase = { id: string; text: string; targets: string[] };

// ── 重なりで一部が残る入力 ─────────────────────────────────────────

const ghpBody = "Wd3Kp9Xm5Qr2Ln7Vc4Zb8Ht1Jf6Gs0YaUeIo";
const awsSeg = "Mn4Bv8Cx2Zq6Wp0Kd9Js3Hf7Gl1Aa5Te3Ry"; // 33 文字へ切る
const chained = "Tk8Wm2Xr6Lp9Qd4Vz1Nc5Hb";
const akia1 = "HJ3KL8MN";
const akiaBody = "QZ5XW9CV2BN7MQ4T";

export const OVERLAP_CASES: ReadonlyArray<OverlapCase> = [
  {
    id: "bearer-jwt",
    text: j("Authorization: Bear", "er ", jwtHeader, ".", jwtPayload, ".", jwtSig),
    targets: [jwtPayload, jwtSig],
    residue: "overlap",
  },
  {
    // aws_secret が 40 文字ちょうど（/t/<33 文字>/ghp）を食い、GitHub のトークンの本体が残る
    id: "aws-secret-github",
    text: j("aws_secret_", "access_key=/t/", awsSeg.slice(0, 33), "/gh", "p_", ghpBody.slice(0, 36)),
    targets: [ghpBody.slice(0, 36)],
    residue: "overlap",
  },
  {
    id: "secret-secret",
    text: j("sec", "ret_sec", "ret_", chained),
    targets: [chained],
    residue: "overlap",
  },
  {
    id: "akia-akia",
    text: j("AKI", "A", akia1, "AKI", "A", akiaBody),
    targets: [akiaBody],
    residue: "overlap",
  },
  {
    id: "jwt-four-segments",
    text: j(jwtHeader, ".", jwtPayload, ".", "eyJ", "rzBvQm8x", ".", jwtSig),
    targets: [jwtSig],
    residue: "overlap",
  },
  {
    id: "password-repeat-budget",
    text: j("pass", "word=").repeat(2_000),
    targets: [],
    residue: "budget",
  },
];

// ── 20,000 コードポイントの境目をまたぐ値 ─────────────────────────

const boundaryValues: ReadonlyArray<{ id: string; key: string; value: string }> = [
  { id: "password", key: j("pass", "word="), value: "Bv6Nm1Kq8Zx3Wp5Ld9Rt2Yc" },
  { id: "github", key: "token ", value: j("gh", "p_", "Fk2Jm7Qx9Wv4Lz1Pn8Rd5Tb3Hs6Yc0Aa1BbC".slice(0, 36)) },
  { id: "emoji", key: j("pass", "word="), value: "Qz7w😀Lm4k😀Xp2v😀Rt9n" },
];

const QUERY_MAX = 20_000;

export const BOUNDARY_CASES: ReadonlyArray<BoundaryCase> = (() => {
  const out: BoundaryCase[] = [];
  for (const b of boundaryValues) {
    const keyCps = Array.from(b.key).length;
    const valueCps = Array.from(b.value).length;
    // 「あ」の数 = 20000 - (区切り + キー) - (値の中で境目より前に残す長さ)
    const make = (id: string, keep: number): BoundaryCase => ({
      id: `boundary-${b.id}-${id}`,
      text: "あ".repeat(QUERY_MAX - 1 - keyCps - keep) + " " + b.key + b.value + " 続きの文",
      targets: [b.id === "github" ? b.value.slice(4) : b.value],
    });
    // 絵文字の値では、境目をサロゲート対の直後ではなく対の位置に置く
    const mid = b.id === "emoji" ? Array.from(b.value).indexOf("😀") + 1 : Math.floor(valueCps / 2);
    out.push(make("mid-value", mid));
    out.push(make("key-value-gap", 0));
    out.push(make("after-value", valueCps));
  }
  return out;
})();

// ── 旧版と比べる入力 ───────────────────────────────────────────────

const FAKE = "FAKEfakeFAKEfake0123456789abcdefABCDEF";

/** tests/test_hooks.sh のフィルターの節と同じ入力。 */
const hooksCases: ReadonlyArray<[string, string]> = [
  ["hooks-api-key", j("api_", "key=sk-abc123456789abcdef\n")],
  ["hooks-password", j("pass", "word=mysecretpass123\n")],
  ["hooks-akia", j("AKI", "AIOSFODNN7EXAMPLE\n")],
  ["hooks-postgres", j("post", "gres://user:pass@localhost/db\n")],
  ["hooks-normal", "This is a normal text\n"],
  ["hooks-ghp", j("token=gh", "p_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789\n")],
  ["hooks-gho", j("GITHUB_TOKEN=gh", "o_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789\n")],
  ["hooks-xoxb", j("SLACK_BOT_TOKEN=xo", "xb-FAKE-TEST-TOKEN-VALUE\n")],
  ["hooks-isac", j("key: isac", "_", FAKE, "xyz です")],
  ["hooks-anthropic", j("ANTHROPIC=sk-", "ant-api03-", FAKE)],
  ["hooks-openai", j("OPENAI sk-", "proj-", FAKE)],
  ["hooks-stripe", j("stripe sk_", "live_", FAKE)],
  ["hooks-google", "maps " + j("AI", "za", FAKE, "FAKEfakeFAKEfake").slice(0, 39)],
  ["hooks-webhook", j("通知先 https://hooks.", "slack.com/services/TFAKE/BFAKE/", FAKE)],
  ["hooks-redis", "REDIS_URL=redis://admin:fakepw123@cache.internal:6379/0"],
  ["hooks-pat", j("PAT github_", "pat_", FAKE)],
  ["hooks-clean-task", "task-management-system-for-the-team の設計"],
  ["hooks-clean-url", "https://github.com/kita-tech/isac/pull/120 を参照"],
  ["hooks-clean-isac", "isac_curl を使う / isac_memory_api_key()"],
  ["hooks-clean-ssh", "ssh git@github.com:org/repo を clone"],
  ["hooks-clean-disk", "disk-usage-alert-threshold を変更"],
  ["hooks-xoxp", j("xo", "xp-FAKE-TEST-TOKEN\n")],
  ["hooks-ntn", j("NOTION_TOKEN=ntn", "_AbCdEfGhIjKlMnOpQrStUvWxYz\n")],
  ["hooks-notion-secret", j("sec", "ret_AbCdEfGhIjKlMnOpQrStUvWxYz123456\n")],
  ["hooks-ctx7", j("CONTEXT7_API_KEY=ctx7", "sk-12345678-1234-1234-1234-123456789012\n")],
  ["hooks-multi", j("api_", "key=sk-abc123456789abcdef pass", "word=secret123\n")],
  ["hooks-jwt", j("eyJ", "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U\n")],
  ["hooks-mongo-srv", j("mongo", "db+srv://user:password@cluster.mongodb.net/db\n")],
  ["hooks-pem-header", pemBegin("RSA ") + "\n"],
  ["hooks-bearer-jwt", j("Authorization: Bear", "er eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc\n")],
  ["hooks-password-long", j("pass", "word=supersecret123\n")],
  ["hooks-database-url", "DATABASE_URL=postgres://admin:P4ssw0rd@dbhost:5432/prod\n"],
  ["hooks-mysql", "conn=mysql://root:s3cr3t@10.0.0.1:3306/app\n"],
  ["hooks-mongo-db", "mongodb+srv://user:mongopw@cluster.mongodb.net/db\n"],
  ["hooks-hello", "hello world\n"],
  ["hooks-argument", j("api_", "key=sk-test1234567890abcdef")],
  ["hooks-env", "API_KEY=sk-test1234567890abcdef\n"],
];

const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\nAgEAAoIBAQC7VJTUt9Us8cKj\n";

const extraCases: ReadonlyArray<[string, string]> = [
  ["pem-lf", "前\n" + pemBegin() + "\n" + pemBody + pemEnd() + "\n後"],
  ["pem-crlf", ("前\n" + pemBegin("RSA ") + "\n" + pemBody + pemEnd("RSA ") + "\n後").replaceAll("\n", "\r\n")],
  ["pem-no-end", pemBegin() + "\n" + pemBody],
  ["pem-nested-begin", pemBegin() + "\n" + pemBegin("OPENSSH ") + "\n" + pemBody + pemEnd() + "\n後"],
  ["pem-two-blocks", pemBegin() + "\nA1b2C3d4\n" + pemEnd() + "\n中\n" + pemBegin("DSA ") + "\nE5f6G7h8\n" + pemEnd("DSA ")],
  ["pem-mismatched-kind", pemBegin("EC ") + "\nA1b2C3d4\n" + pemEnd("RSA ")],
  ["newline-lf", j("pass", "word=abcd1234\nnext line\n")],
  ["newline-cr", j("pass", "word=abcd1234\rnext line\r")],
  ["newline-crlf", j("pass", "word=abcd1234\r\nnext line\r\n")],
  ["newline-trailing-many", j("pass", "word=abcd1234\n\n\n\n")],
  ["newline-only", "\n\n\n"],
  ["empty", ""],
  ["blank", "   \t  "],
  ["newline-in-gap", j("pass", "word\n=\nabcd1234")],
  ["fullwidth-value", j("pass", "word=ａｂｃｄ１２３４")],
  ["fullwidth-equals", j("pass", "word＝abcd1234")],
  ["nbsp-gap", j("pass", "word = abcd1234")],
  ["ideographic-space-gap", j("pass", "word　=　abcd1234")],
  ["vertical-tab-gap", j("pass", "word\x0b=\x0babcd1234")],
  ["formfeed-gap", j("pass", "word\f=\fabcd1234")],
  ["nel-gap", j("pass", "word\u0085=abcd1234")],
  ["japanese-value", j("pass", "word=ああああ")],
  ["japanese-value-short", j("pass", "word=ああ")],
  ["emoji-value", j("pass", "word=😀😀")],
  ["emoji-around", "😀 " + j("pass", "word=abcd1234") + " 🎉"],
  ["nul-inside", j("pass\0", "word=abcd1234")],
  ["nul-and-newline", j("abc\0\n", "pass", "word=abcd1234\n\0\n")],
  ["long-s", j("ſecret=", "abcdefgh12345")],
  ["kelvin", j("api_Key=", "abcdefgh12345678")],
  ["sk-after-japanese", j("あsk-", "proj-", FAKE)],
  ["sk-after-letter", j("asksk-", "proj-", FAKE)],
  ["ntn-mask-error", j("sec", "ret=ntn_a")],
  ["replacement-symbols", j("pass", "word=$&$1abc")],
  ["replacement-symbols-2", j("pass", "word=$$\\1\\0 ok")],
  ["url-after-alnum", j("abchttps://", "user:pw9zz@host.example/x")],
  ["url-after-digits", j("123redis://", "user:pw9zz@host.example")],
  ["jwt-after-alnum", j("abc", jwtHeader, ".", jwtPayload, ".", jwtSig)],
  ["jwt-after-eyj", j("eyJ", "aaaa", jwtHeader, ".", jwtPayload, ".", jwtSig)],
  ["long-90k", "x".repeat(45_000) + j(" pass", "word=abcd1234 ") + "y".repeat(45_000) + j(" pass", "wd=wxyz5678")],
];

/** 旧版の出力と比べる全件。 */
export const MASK_CASES: ReadonlyArray<MaskCase> = [
  ...hooksCases.map(([id, text]) => ({ id, text })),
  ...SAMPLES.map((x) => ({ id: `sample-${x.id}`, text: `前の文 ${x.match} 後の文` })),
  ...extraCases.map(([id, text]) => ({ id, text })),
  ...OVERLAP_CASES.map((x) => ({ id: `overlap-${x.id}`, text: x.text })),
  ...BOUNDARY_CASES.map((x) => ({ id: x.id, text: x.text })),
];
