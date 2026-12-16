import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProjectId, resolveConfig, validateProjectId } from "../runtime/src/config";
import { IsacError } from "../client/src/errors";

/** 値が null のファイルは「あるが読めない」。odd は「何かあるが普通のファイルではない」（リンク切れ・ディレクトリ）。 */
function mkfs(files: Record<string, string | null>, odd: string[] = []) {
  return {
    exists: (p: string) => p in files || odd.includes(p),
    isFile: (p: string) => p in files,
    readFile: (p: string) => (p in files ? files[p] : null),
  };
}
const HOME = "/home/u";
const CFG = "/home/u/.isac/config.yaml";
const env = (o: Record<string, string | undefined> = {}) => ({ HOME, ...o });
function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof IsacError);
    return e.code;
  }
  return "none";
}
const proj = (line: string) => ({ "/w/.isac.yaml": line });

test("URL: env wins over config; trailing slashes removed; default", () => {
  const fs = mkfs({ [CFG]: "memory_service_url: http://cfg\n", ...proj("project_id: demo\n") });
  assert.equal(resolveConfig(env({ MEMORY_SERVICE_URL: "http://x//" }), "/w", fs).baseUrl, "http://x");
  assert.equal(resolveConfig(env(), "/w", fs).baseUrl, "http://cfg");
  assert.equal(resolveConfig(env({ MEMORY_SERVICE_URL: "" }), "/w", fs).baseUrl, "http://cfg");
  assert.equal(resolveConfig(env(), "/w", mkfs(proj("project_id: demo"))).baseUrl, "http://localhost:8100");
  assert.equal(resolveConfig(env({ MEMORY_SERVICE_URL: "/" }), "/w", mkfs(proj("project_id: demo"))).baseUrl, "http://localhost:8100");
});

test("URL/key: config.yaml quotes, comment, CRLF like isac-memory-url", () => {
  const fs = mkfs({
    [CFG]: "memory_service_url: \"http://c//\" # note\r\nmemory_api_key: 'k1' #x\r\n",
    ...proj("project_id: demo"),
  });
  const c = resolveConfig(env(), "/w", fs);
  assert.equal(c.baseUrl, "http://c");
  assert.equal(c.apiKey, "k1");
  assert.equal(resolveConfig(env({ ISAC_MEMORY_API_KEY: "e" }), "/w", fs).apiKey, "e");
  assert.equal(resolveConfig(env({ ISAC_MEMORY_API_KEY: "" }), "/w", fs).apiKey, "k1");
  assert.equal(resolveConfig(env(), "/w", mkfs(proj("project_id: demo"))).apiKey, null);
  // '#' without preceding space is kept
  const f2 = mkfs({ [CFG]: "memory_api_key: ab#cd\n", ...proj("project_id: demo") });
  assert.equal(resolveConfig(env(), "/w", f2).apiKey, "ab#cd");
});

test("ISAC_GLOBAL_DIR overrides HOME/.isac", () => {
  const fs = mkfs({ "/g/config.yaml": "memory_service_url: http://g\n", ...proj("project_id: demo") });
  const c = resolveConfig(env({ ISAC_GLOBAL_DIR: "/g" }), "/w", fs);
  assert.equal(c.baseUrl, "http://g");
  assert.equal(c.globalDir, "/g");
  assert.equal(resolveConfig(env(), "/w", fs).globalDir, "/home/u/.isac");
});

test("project: found in parent directory", () => {
  const fs = mkfs({ "/w/.isac.yaml": "team_id: t\nproject_id: demo\n" });
  const c = resolveConfig(env(), "/w/a/b", fs);
  assert.equal(c.projectId, "demo");
  assert.equal(c.projectSource, "local");
});

test("yaml-variants", () => {
  const ok = (l: string) => resolveConfig(env(), "/w", mkfs(proj(l))).projectId;
  assert.equal(ok('project_id: "demo"'), "demo");
  assert.equal(ok("project_id: 'demo'"), "demo");
  assert.equal(ok("project_id: demo\r\n"), "demo");
  assert.equal(code(() => ok("project_id: demo # c")), "CONFIG");
  assert.equal(code(() => ok("project_id:")), "CONFIG");
  assert.equal(code(() => ok("project_id: -demo")), "CONFIG");
  assert.equal(code(() => ok("project_id: a/b")), "CONFIG");
  assert.equal(code(() => ok("project_id: " + "a".repeat(65))), "CONFIG");
  assert.equal(ok("project_id: " + "a".repeat(64)), "a".repeat(64));
});

test("parseProjectId: the shared reading of .isac.yaml (same results as resolveConfig)", () => {
  assert.equal(parseProjectId('project_id: "demo"\n'), "demo");
  assert.equal(parseProjectId("project_id: 'demo'\n"), "demo");
  assert.equal(parseProjectId("project_id: demo\r\n"), "demo");
  assert.equal(parseProjectId('# team setting\nproject_id: "demo"\nteam_id: t\n'), "demo");
  assert.equal(parseProjectId("team_id: t\n"), null);
  assert.equal(parseProjectId(""), null);
  // 行頭でない project_id は数えない（コメントアウト・字下げ）
  assert.equal(parseProjectId("# project_id: x\n  project_id: y\n"), null);
  // 最初の行だけを読む
  assert.equal(parseProjectId("project_id: a\nproject_id: b\n"), "a");
  assert.equal(code(() => parseProjectId("project_id: demo # c\n")), "CONFIG");
  assert.equal(code(() => parseProjectId('project_id: "demo" # c\n')), "CONFIG");
  assert.equal(code(() => parseProjectId("project_id:\n")), "CONFIG");
  assert.equal(code(() => parseProjectId("project_id: -demo\n")), "CONFIG");
  assert.equal(code(() => parseProjectId("project_id: a/b\n")), "CONFIG");
  assert.equal(code(() => parseProjectId("project_id: " + "a".repeat(65))), "CONFIG");
  assert.equal(parseProjectId("project_id: " + "a".repeat(64)), "a".repeat(64));
  // resolveConfig と同じ結果になる（同じ関数を通る）
  for (const l of ['project_id: "demo"', "project_id: 'demo'", "project_id: demo\r\n", "project_id: demo # c", "project_id: -demo"]) {
    const viaParse = (() => {
      try {
        return parseProjectId(l);
      } catch (e) {
        return (e as IsacError).code;
      }
    })();
    const viaResolve = (() => {
      try {
        return resolveConfig(env(), "/w", mkfs(proj(l))).projectId;
      } catch (e) {
        return (e as IsacError).code;
      }
    })();
    assert.equal(viaParse, viaResolve, l);
  }
});

test("invalid local project_id does not fall through to default_project", () => {
  const fs = mkfs({ [CFG]: "default_project: g\n", "/w/.isac.yaml": "project_id: -x\n" });
  assert.equal(code(() => resolveConfig(env(), "/w", fs)), "CONFIG");
});

test("default_project: global; .isac.yaml without project_id falls to it", () => {
  const fs = mkfs({ [CFG]: 'default_project: "gp" # c\n', "/w/.isac.yaml": "team_id: t\n" });
  const c = resolveConfig(env(), "/w", fs);
  assert.equal(c.projectId, "gp");
  assert.equal(c.projectSource, "global");
  assert.equal(resolveConfig(env(), "/w", mkfs({ [CFG]: "default_project: gp\n" })).projectSource, "global");
});

test("no project anywhere -> CONFIG; messages carry no values", () => {
  assert.equal(code(() => resolveConfig(env(), "/w", mkfs({}))), "CONFIG");
  assert.throws(
    () => resolveConfig(env({ MEMORY_SERVICE_URL: "http://secret" }), "/w", mkfs(proj("project_id: a/b"))),
    (e: unknown) => {
      assert.ok(e instanceof IsacError);
      assert.equal(e.code, "CONFIG");
      assert.ok(!e.message.includes("a/b"));
      assert.ok(!e.message.includes("secret"));
      return true;
    },
  );
});

test("URL: no scheme / credentials / unparsable / non-http scheme -> CONFIG without the URL in the message", () => {
  const fs = mkfs(proj("project_id: demo"));
  for (const url of [
    "localhost:8100",
    "127.0.0.1:8100",
    "http://u:p@host:8100/",
    "https://user@host",
    "http://:pw@host",
    "http://exa mple",
    "http://[::1",
    "not a url",
    "ftp://host",
    "file:///etc/passwd",
    "http://host:8100/?x=1",
    "http://host:8100?",
    "http://host:8100#frag",
    "http://host:8100/#",
    "https://host/base?k=v#f",
  ]) {
    assert.throws(
      () => resolveConfig(env({ MEMORY_SERVICE_URL: url }), "/w", fs),
      (e: unknown) => {
        assert.ok(e instanceof IsacError, url);
        assert.equal(e.code, "CONFIG", url);
        for (const part of ["localhost", "127.0.0.1", "host", "u:p", "user", "pw", "exa", "passwd"]) {
          assert.ok(!e.message.includes(part), `${url}: ${e.message}`);
        }
        return true;
      },
      url,
    );
  }
  // config.yaml からの値も同じ検査
  const f2 = mkfs({ [CFG]: "memory_service_url: http://k:s@cfg\n", ...proj("project_id: demo") });
  assert.equal(code(() => resolveConfig(env(), "/w", f2)), "CONFIG");
  // config.yaml のクエリ・フラグメントも同じ検査
  const f3 = mkfs({ [CFG]: "memory_service_url: http://cfg/?x=1\n", ...proj("project_id: demo") });
  assert.equal(code(() => resolveConfig(env(), "/w", f3)), "CONFIG");
  // 受理する形
  assert.equal(resolveConfig(env({ MEMORY_SERVICE_URL: "https://h.example/base/" }), "/w", fs).baseUrl, "https://h.example/base");
  assert.equal(resolveConfig(env({ MEMORY_SERVICE_URL: "HTTP://H:8100" }), "/w", fs).baseUrl, "HTTP://H:8100");
});

test("no HOME and no ISAC_GLOBAL_DIR -> CONFIG", () => {
  assert.equal(code(() => resolveConfig({}, "/w", mkfs(proj("project_id: demo")))), "CONFIG");
});

test("validateProjectId boundaries", () => {
  for (const [id, v] of [
    ["a", true], ["a".repeat(64), true], ["a".repeat(65), false], ["", false],
    ["a b", false], ["a\tb", false], ["a\x01b", false], ["a\\b", false], ["a/b", false],
    [".a", false], ["a.", false], ["-a", false], ["a-", false], ["a.b-c", true], ["日本", true],
  ] as [string, boolean][]) assert.equal(validateProjectId(id), v, JSON.stringify(id));
});

test("unreadable nearest .isac.yaml -> CONFIG; does not fall back to the parent's project_id", () => {
  const fs = mkfs({ "/w/a/.isac.yaml": null, "/w/.isac.yaml": "project_id: parent\n", [CFG]: "default_project: g\n" });
  assert.throws(() => resolveConfig(env(), "/w/a/b", fs), (e: unknown) => {
    assert.ok(e instanceof IsacError);
    assert.equal(e.code, "CONFIG");
    assert.ok(!e.message.includes("parent"));
    return true;
  });
  // 読めれば一番近いものを使い、親は見ない
  const ok = mkfs({ "/w/a/.isac.yaml": "team_id: t\n", "/w/.isac.yaml": "project_id: parent\n", [CFG]: "default_project: g\n" });
  assert.equal(resolveConfig(env(), "/w/a/b", ok).projectId, "g");
  assert.equal(resolveConfig(env(), "/w/a/b", ok).projectSource, "global");
});

test("nearest .isac.yaml that is a dangling link or a directory -> CONFIG; does not fall back to the parent", () => {
  const files = { "/w/.isac.yaml": "project_id: parent\n", [CFG]: "default_project: g\n" };
  assert.throws(() => resolveConfig(env(), "/w/a/b", mkfs(files, ["/w/a/.isac.yaml"])), (e: unknown) => {
    assert.ok(e instanceof IsacError);
    assert.equal(e.code, "CONFIG");
    assert.ok(!e.message.includes("parent"));
    return true;
  });
  // 何も無ければ（odd にも無ければ）今までどおり上の階層の .isac.yaml を使う
  assert.equal(resolveConfig(env(), "/w/a/b", mkfs(files)).projectId, "parent");
  // 異常は一番近い階層だけで判定する（上の階層の異常は、近い .isac.yaml があれば見ない）
  const near = { "/w/a/.isac.yaml": "project_id: child\n", [CFG]: "default_project: g\n" };
  assert.equal(resolveConfig(env(), "/w/a/b", mkfs(near, ["/w/.isac.yaml"])).projectId, "child");
});

test("config.yaml that is a dangling link or a directory -> CONFIG only when a value has to come from it", () => {
  const odd = mkfs(proj("project_id: demo"), [CFG]);
  // 環境変数と .isac.yaml で決まれば見ない → 成功
  const c = resolveConfig(env({ MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" }), "/w", odd);
  assert.equal(c.baseUrl, "http://e");
  assert.equal(c.projectId, "demo");
  // URL・鍵・default_project のどれかが要れば CONFIG
  assert.equal(code(() => resolveConfig(env({ ISAC_MEMORY_API_KEY: "k" }), "/w", odd)), "CONFIG");
  assert.equal(code(() => resolveConfig(env({ MEMORY_SERVICE_URL: "http://e" }), "/w", odd)), "CONFIG");
  const noLocal = mkfs({}, [CFG]);
  assert.equal(code(() => resolveConfig(env({ MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" }), "/w", noLocal)), "CONFIG");
  // 無いだけなら今までどおり値なし（既定の URL）
  assert.equal(resolveConfig(env({ ISAC_MEMORY_API_KEY: "k" }), "/w", mkfs(proj("project_id: demo"))).baseUrl, "http://localhost:8100");
});

test("unreadable config.yaml -> CONFIG only when a value has to come from it", () => {
  const unreadable = mkfs({ [CFG]: null, ...proj("project_id: demo") });
  // 環境変数に URL・鍵があり、.isac.yaml に project_id があれば config.yaml は読まない → 成功
  const c = resolveConfig(env({ MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" }), "/w", unreadable);
  assert.equal(c.baseUrl, "http://e");
  assert.equal(c.apiKey, "k");
  assert.equal(c.projectId, "demo");
  // URL が環境変数に無い → config.yaml が要る → CONFIG
  assert.equal(code(() => resolveConfig(env({ ISAC_MEMORY_API_KEY: "k" }), "/w", unreadable)), "CONFIG");
  assert.equal(code(() => resolveConfig(env(), "/w", unreadable)), "CONFIG");
  // 鍵が環境変数に無い → config.yaml が要る → CONFIG
  assert.equal(code(() => resolveConfig(env({ MEMORY_SERVICE_URL: "http://e" }), "/w", unreadable)), "CONFIG");
  // .isac.yaml に project_id が無い → default_project が要る → CONFIG
  const noLocal = mkfs({ [CFG]: null, "/w/.isac.yaml": "team_id: t\n" });
  assert.equal(code(() => resolveConfig(env({ MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" }), "/w", noLocal)), "CONFIG");
  // config.yaml が無い（ファイルが無い）のは読めないのとは違い、既定のまま
  assert.equal(resolveConfig(env({ ISAC_MEMORY_API_KEY: "k" }), "/w", mkfs(proj("project_id: demo"))).baseUrl, "http://localhost:8100");
});

// ---- Phase 3C: Claude の Hook の経路だけ CLAUDE_PROJECT を読む（projectSource:"claude"） ----

test("claudeProject: .isac.yaml → CLAUDE_PROJECT → default_project の順", () => {
  const both = mkfs({ [CFG]: "default_project: g\n", ...proj("project_id: local1\n") });
  // .isac.yaml が勝つ
  const a = resolveConfig(env({ CLAUDE_PROJECT: "cp" }), "/w", both, { claudeProject: true });
  assert.equal(a.projectId, "local1");
  assert.equal(a.projectSource, "local");
  // .isac.yaml が無ければ CLAUDE_PROJECT
  const noLocal = mkfs({ [CFG]: "default_project: g\n" });
  const b = resolveConfig(env({ CLAUDE_PROJECT: "cp" }), "/w", noLocal, { claudeProject: true });
  assert.equal(b.projectId, "cp");
  assert.equal(b.projectSource, "claude");
  // 空の CLAUDE_PROJECT は無いのと同じ → default_project
  const c = resolveConfig(env({ CLAUDE_PROJECT: "" }), "/w", noLocal, { claudeProject: true });
  assert.equal(c.projectId, "g");
  assert.equal(c.projectSource, "global");
  // .isac.yaml に project_id の行が無ければ CLAUDE_PROJECT
  const teamOnly = mkfs({ [CFG]: "default_project: g\n", "/w/.isac.yaml": "team_id: t\n" });
  assert.equal(resolveConfig(env({ CLAUDE_PROJECT: "cp" }), "/w", teamOnly, { claudeProject: true }).projectSource, "claude");
});

test("claudeProject を付けない呼び出し（CLI）は CLAUDE_PROJECT を読まない", () => {
  const noLocal = mkfs({ [CFG]: "default_project: g\n" });
  const r = resolveConfig(env({ CLAUDE_PROJECT: "cp" }), "/w", noLocal);
  assert.equal(r.projectId, "g");
  assert.equal(r.projectSource, "global");
  assert.equal(resolveConfig(env({ CLAUDE_PROJECT: "cp" }), "/w", noLocal, { claudeProject: false }).projectId, "g");
  assert.equal(code(() => resolveConfig(env({ CLAUDE_PROJECT: "cp" }), "/w", mkfs({}))), "CONFIG");
});

test("claudeProject: 不正な CLAUDE_PROJECT は CONFIG（default_project に落ちない。値を文に含めない）", () => {
  const noLocal = mkfs({ [CFG]: "default_project: g\n" });
  for (const bad of ["a/b", "-x", "x.", "a b", "a".repeat(65), "x\ny"]) {
    assert.throws(
      () => resolveConfig(env({ CLAUDE_PROJECT: bad }), "/w", noLocal, { claudeProject: true }),
      (e: unknown) => e instanceof IsacError && e.code === "CONFIG" && !e.message.includes(bad),
      JSON.stringify(bad),
    );
  }
  // 64 文字ちょうどは通る
  assert.equal(resolveConfig(env({ CLAUDE_PROJECT: "a".repeat(64) }), "/w", noLocal, { claudeProject: true }).projectId, "a".repeat(64));
  // 不正な .isac.yaml は CLAUDE_PROJECT に落ちない
  const badLocal = mkfs({ [CFG]: "default_project: g\n", ...proj("project_id: -x\n") });
  assert.equal(code(() => resolveConfig(env({ CLAUDE_PROJECT: "cp" }), "/w", badLocal, { claudeProject: true })), "CONFIG");
});

test("claudeProject: CLAUDE_PROJECT で決まれば default_project のための config.yaml は読まない", () => {
  const odd = mkfs({}, [CFG]);
  const r = resolveConfig(env({ CLAUDE_PROJECT: "cp", MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" }), "/w", odd, { claudeProject: true });
  assert.equal(r.projectId, "cp");
});
