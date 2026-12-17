// マスクの前後で、検索の ID と順位がどう変わるかを比べる（Phase 3E Task 6）。npm test には入れない。
// 使い方（packages/ から。Node 24 以上。使い捨ての Memory Service に向ける。ほかのテストを流していないときに）:
//   node test/compare-mask-search.mjs --url http://127.0.0.1:8200
// 合成の記憶を使い捨てのプロジェクト（mask-eval-<乱数>）に入れ、合成の発言を原文のままとマスク後の 2 版にして
// scripts/eval-context.py（/context と /search）と POST /context/{id}/find（scenes は build、extra 10）を流す。
// 版を流す順を入れ替えて 2 回行う。実データは使わない。接続先はループバックだけ。API キーは子にも渡さない。
// 終了値: 0＝比べられて、秘密の無い対照に差が無い／1＝対照に差がある／2＝比べられなかった（表は出さない）。
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(PKG, "..");
const EVAL = join(REPO, "scripts", "eval-context.py");
const DEFINITIONS = join(REPO, ".claude", "hooks", "sensitive-patterns.json");
const SCENES = ["build"];
const EXTRA = 10;
/** /search に渡る発言の長さ（eval-context.py と同じ）。これを超える発言の /search・find の差は、一致した語では説明しない */
const SEARCH_QUERY_MAX = 2000;
/**
 * /search の query（URL エンコード後）の上限のバイト数。Docker 版の Memory Service は Node の標準の上限（要求行とヘッダーで
 * 16,384 バイト）を超えると 431 を返すので、ほかの引数とヘッダーの分を残す
 */
const SEARCH_URL_BYTES_MAX = 12_000;

/** 比べられなかった。表を出さずに終了 2 */
class Incomparable extends Error {}
const give = (why) => { throw new Incomparable(why); };

function parseUrl(argv) {
  if (argv.length !== 2 || argv[0] !== "--url") give("使い方: node test/compare-mask-search.mjs --url http://127.0.0.1:8200");
  let url;
  try { url = new URL(argv[1]); } catch { give("URL が不正です"); }
  if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    give("接続先はループバック（localhost・127.0.0.1・[::1]）だけです");
  }
  if (url.username || url.password || url.search || url.hash) give("URL が不正です");
  return url.href.replace(/\/+$/, "");
}

/** 本物のマスクと合成の試料を束ねて読み込む。 */
async function load(dir) {
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, [
    `export { createMask } from ${JSON.stringify(join(PKG, "runtime", "src", "mask.ts"))};`,
    `export { SAMPLES } from ${JSON.stringify(join(PKG, "test", "fixtures", "mask-corpus.ts"))};`,
  ].join("\n"));
  const out = join(dir, "entry.mjs");
  execFileSync(join(PKG, "node_modules", ".bin", "esbuild"), [
    entry, "--bundle", "--platform=node", "--format=esm", `--outfile=${out}`, "--log-level=warning",
  ], { stdio: ["ignore", "ignore", "inherit"] });
  return import(pathToFileURL(out).href);
}

async function postJson(url, body) {
  let r;
  try {
    r = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000), redirect: "error",
    });
  } catch {
    give(`通信できません: POST ${new URL(url).pathname}`);
  }
  if (r.status !== 200) give(`POST ${new URL(url).pathname} が ${r.status}`);
  try { return await r.json(); } catch { give(`POST ${new URL(url).pathname} の応答が JSON ではありません`); }
}

// ---- 合成の記憶と発言 ----

const TOPICS = [
  "ログイン画面の入力の検査", "デプロイの手順の確認", "キャッシュの無効化の時期", "データベースの移行の順序",
  "通知メールの再送の間隔", "検索の順位の調整", "ファイルの取り込みの上限", "画面の余白の調整",
];

/** 記憶。秘密と関係の無い話題、認証・トークン・password・masked の語を持つもの、試料の値と同じ文字列を含むもの。 */
function memories(samples) {
  const out = [];
  const add = (label, scene, content) => out.push({ label, scene, content, headline: `${content.slice(0, 40)}。合成の記憶` });
  TOPICS.forEach((t, i) => add(`topic-build-${i + 1}`, "build", `${t}は設定ファイルの値で決める。直すときに要る`));
  TOPICS.slice(0, 6).forEach((t, i) => add(`topic-operate-${i + 1}`, "operate", `${t}は運用の手順書に従う。サービスを動かすときに要る`));
  add("word-auth", "build", "認証の auth_token は期限を過ぎたら取り直す。認証の処理を直すときに要る");
  add("word-token", "build", "アクセストークン（access token）の更新は 1 回だけにする");
  add("word-password", "build", "password の入力欄は画面に値を出さない");
  add("word-masked", "build", "masked の表示は機密情報を置き換えた印。ログを読むときに要る");
  add("word-apikey", "operate", "api_key は環境変数から読み、ログに出さない");
  add("word-secret", "operate", "secret の値は設定のファイルに書かず、サービスの起動時に渡す");
  for (const id of ["password", "bearer_token", "api_key"]) {
    const s = samples.find((x) => x.id === id);
    if (s === undefined) give(`試料がありません: ${id}`);
    add(`value-${id}`, "build", `試験用の値 ${s.secret} は見本の設定にだけ使う`);
  }
  return out;
}

/** 発言。秘密の無い対照、試料の全件と話題の語、名前だけで誤って検出される発言、長い発言。 */
function prompts(samples) {
  const out = [];
  const add = (kind, prompt) => out.push({ name: `c${String(out.length + 1).padStart(2, "0")}`, kind, prompt });
  // 1 件目は対照の基準。build の記憶が scene に、operate の記憶が extra に出る
  add("control", "キャッシュの無効化の時期と、デプロイの手順の確認をしたい");
  add("control", "認証の処理で、アクセストークンの更新がうまくいかないので直す");
  add("control", "通知メールの再送の間隔と検索の順位の調整を見直す");
  add("control", "データベースの移行の順序を運用の手順書で確かめる");
  add("control", "画面の余白の調整と、ファイルの取り込みの上限を直す");
  samples.forEach((s, i) => add("sample", `${TOPICS[i % TOPICS.length]}の件。認証の設定にある ${s.match} を使う所を直して`));
  add("false-positive", "aws_secret_access_key という名前の扱いと、デプロイの手順の確認をしたい");
  // 2,000 コードポイントを超える長さ。日本語だけだと /search の URL がサービスの上限を超えるので、ASCII を主にする
  const long = "Please check the search ranking and the auth token handling step by step. 検索の順位と認証のトークンを直す。".repeat(40);
  add("long", `${long}\n${samples[0].match}`);
  return out;
}

/** eval-context.py が GET /search に入れる query（先頭 2,000 コードポイント）の、URL エンコード後のバイト数（Python の urlencode と同じ数え方） */
function searchQueryBytes(prompt) {
  let n = 0;
  for (const b of Buffer.from(Array.from(prompt).slice(0, SEARCH_QUERY_MAX).join(""), "utf8")) {
    n += /[A-Za-z0-9_.~ -]/.test(String.fromCharCode(b)) ? 1 : 3;
  }
  return n;
}

// ---- 実行 ----

/** eval-context.py を 1 版流し、ケース名 → 結果を返す。失敗・欠け・エラーは比べられない扱い。 */
function evalRun(dir, url, label, projectId, cases) {
  const gd = mkdtempSync(join(dir, `eval-${label}-`));
  const file = join(gd, "cases.json");
  writeFileSync(file, JSON.stringify({ cases: cases.map((c) => ({ name: c.name, project_id: projectId, prompt: c.prompt })) }));
  const env = { ...process.env, ISAC_GLOBAL_DIR: gd, MEMORY_SERVICE_URL: url };
  delete env.ISAC_MEMORY_API_KEY;
  try {
    execFileSync("python3", [EVAL, "--cases", file, "--save", "--label", label], {
      env, stdio: ["ignore", "ignore", "inherit"], timeout: 600_000,
    });
  } catch {
    give(`eval-context.py（${label}）が失敗しました`);
  }
  let results;
  try {
    const saved = join(gd, "eval", "results");
    const files = readdirSync(saved).filter((f) => f.endsWith(`-${label}.json`));
    if (files.length !== 1) throw new Error("count");
    results = JSON.parse(readFileSync(join(saved, files[0]), "utf8")).results;
  } catch {
    give(`eval-context.py（${label}）の保存結果がありません`);
  }
  if (!Array.isArray(results) || results.length !== cases.length) give(`${label}: ケースの数が入力と違います`);
  const byName = new Map(results.map((r) => [r.name, r]));
  for (const c of cases) {
    const r = byName.get(c.name);
    if (r === undefined || "error" in r) give(`${label} ${c.name}: ${r?.error ?? "結果がありません"}`);
    for (const id of r.injected_ids) {
      if (!Array.isArray(r.matched_terms?.[id]) || r.matched_terms[id].length === 0) give(`${label} ${c.name}: ${id} の一致した語がありません`);
    }
  }
  return byName;
}

async function findRun(url, projectId, cases) {
  const out = new Map();
  for (const c of cases) {
    const r = await postJson(`${url}/context/${projectId}/find`, { scenes: SCENES, query: c.prompt, extra: EXTRA });
    const ids = (list) => {
      if (!Array.isArray(list) || list.some((x) => typeof x?.id !== "string")) give(`find ${c.name}: 応答の形が不正です`);
      return list.map((x) => x.id);
    };
    out.set(c.name, { scene: ids(r.scene), extra: ids(r.extra) });
  }
  return out;
}

const KINDS = ["injected", "search", "scene", "extra"];

/** 1 版を流し、ケース名 → {injected, search, scene, extra, terms} を返す。 */
async function version(dir, url, label, projectId, cases) {
  const evaluated = evalRun(dir, url, label, projectId, cases);
  const found = await findRun(url, projectId, cases);
  return new Map(cases.map((c) => {
    const r = evaluated.get(c.name);
    return [c.name, { injected: r.injected_ids, search: r.search_ids, ...found.get(c.name), terms: r.matched_terms }];
  }));
}

// ---- 比較と区分 ----

const norm = (s) => s.normalize("NFKC").toLowerCase();

/** マスク後の発言にある [MASKED:名前] から生まれる語 */
function tagWords(masked) {
  const out = new Set();
  for (const m of norm(masked).matchAll(/\[masked:([a-z0-9_-]+)\]/g)) {
    out.add("masked");
    out.add(m[1]);
    for (const part of m[1].split(/[_-]/)) if (part !== "") out.add(part);
  }
  return out;
}

/** 順位が変わった（片方にだけあるものを含む）ID */
function changed(a, b) {
  const rank = (list, id) => (list.includes(id) ? list.indexOf(id) + 1 : null);
  return [...new Set([...a, ...b])]
    .map((id) => ({ id, raw: rank(a, id), masked: rank(b, id) }))
    .filter((d) => d.raw !== d.masked);
}

/** 1 ケースの差に区分を付ける（計画書 Task 6 の決まり）。 */
function classify(c, raw, masked) {
  const after = norm(c.masked);
  const tags = tagWords(c.masked);
  const injected = changed(raw.injected, masked.injected).map((d) => {
    const rawTerms = d.raw === null ? [] : raw.terms[d.id];
    const maskedTerms = d.masked === null ? [] : masked.terms[d.id];
    const known = new Set(rawTerms.map(norm));
    const reasons = [];
    if (rawTerms.some((t) => !after.includes(norm(t)))) reasons.push("消えた語");
    if (maskedTerms.some((t) => !known.has(norm(t)) && tags.has(norm(t)))) reasons.push("タグの語");
    return { ...d, kind: "injected", why: reasons.join("・") };
  });
  const hasWords = injected.some((d) => d.why !== "");
  for (const d of injected) if (d.why === "") d.why = hasWords ? "枠の入れ替わり" : "説明できない";
  // 区分を付け終えてから対応を作る（「枠の入れ替わり」も、同じ ID の search・extra の差に引き継ぐ）
  const classified = new Map(injected.filter((d) => d.why !== "説明できない").map((d) => [d.id, d.why]));
  const short = [...c.prompt].length <= SEARCH_QUERY_MAX;
  const others = ["search", "scene", "extra"].flatMap((kind) => changed(raw[kind], masked[kind]).map((d) => ({
    ...d, kind,
    // /search と find は一致した語を返さない。scene は発言の言葉に依存しない
    why: kind !== "scene" && short && classified.has(d.id) ? `${classified.get(d.id)}（context の語から）` : "説明できない",
  })));
  return [...injected, ...others];
}

// ---- 本体 ----

async function compare(dir, argv) {
  const url = parseUrl(argv);
  const { createMask, SAMPLES } = await load(dir);
  const mask = createMask(DEFINITIONS);
  const cases = prompts(SAMPLES);
  for (const c of cases) {
    try { c.masked = await mask(c.prompt); } catch { give(`${c.name}: マスクできない発言が入っています`); }
    if (c.kind === "control" && c.masked !== c.prompt) give(`${c.name}: 対照の発言がマスクされます`);
    for (const text of [c.prompt, c.masked]) {
      if (c.kind === "long" && Array.from(text).length <= SEARCH_QUERY_MAX) give(`${c.name}: 長い発言が短すぎます`);
      if (searchQueryBytes(text) > SEARCH_URL_BYTES_MAX) give(`${c.name}: /search の URL が長すぎます`);
    }
  }

  const projectId = `mask-eval-${randomBytes(4).toString("hex")}`;
  const aliases = new Map();
  for (const m of memories(SAMPLES)) {
    const r = await postJson(`${url}/store`, {
      content: `${m.content}（${projectId}）`, headline: m.headline, type: "knowledge", scope: "project", scope_id: projectId,
      category: "other", tags: ["mask-eval"], scenes: [m.scene],
    });
    if (typeof r.id !== "string") give("保存の応答に ID がありません");
    aliases.set(r.id, { alias: `M${String(aliases.size + 1).padStart(2, "0")}`, label: m.label, scene: m.scene });
  }

  const rawCases = cases.map((c) => ({ name: c.name, prompt: c.prompt }));
  const maskedCases = cases.map((c) => ({ name: c.name, prompt: c.masked }));
  const first = { raw: await version(dir, url, "raw", projectId, rawCases) };
  first.masked = await version(dir, url, "masked", projectId, maskedCases);
  const second = { masked: await version(dir, url, "masked", projectId, maskedCases) };
  second.raw = await version(dir, url, "raw", projectId, rawCases);
  for (const label of ["raw", "masked"]) {
    for (const c of cases) {
      const a = first[label].get(c.name);
      const b = second[label].get(c.name);
      if (KINDS.some((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))) give(`${label} ${c.name}: 流す順を入れ替えると結果が変わります`);
    }
  }

  // 対照の基準の発言で、build が scene に、operate が extra に出ていなければ比べられていない
  const base = cases[0].name;
  if (first.raw.get(base).extra.length === 0 && first.masked.get(base).extra.length === 0) give("対照の extra が両方の版で空です");
  const sceneOf = (id) => aliases.get(id)?.scene;
  if (!["raw", "masked"].some((l) => first[l].get(base).scene.some((id) => sceneOf(id) === "build"))) give("対照の scene に build の記憶がありません");
  if (!["raw", "masked"].some((l) => first[l].get(base).extra.some((id) => sceneOf(id) === "operate"))) give("対照の extra に operate の記憶がありません");

  const rows = cases.map((c) => ({ c, raw: first.raw.get(c.name), masked: first.masked.get(c.name) }))
    .map((r) => ({ ...r, diffs: classify(r.c, r.raw, r.masked) }));
  return render(projectId, aliases, rows);
}

function render(projectId, aliases, rows) {
  const name = (id) => aliases.get(id)?.alias ?? id;
  const list = (ids) => ids.map(name).join(" ") || "-";
  const controls = rows.filter((r) => r.c.kind === "control");
  const controlDiffs = controls.reduce((n, r) => n + r.diffs.length, 0);
  const all = rows.flatMap((r) => r.diffs);
  const count = new Map();
  for (const d of all) count.set(`${d.kind}: ${d.why}`, (count.get(`${d.kind}: ${d.why}`) ?? 0) + 1);

  const lines = [
    "# マスク前後の検索の比較",
    "",
    `- プロジェクト: ${projectId}（合成の記憶 ${aliases.size} 件・合成の発言 ${rows.length} 件）`,
    "- 版を流す順を入れ替えた 2 回の結果: 一致",
    `- 対照（秘密なし ${controls.length} 件）の差: ${controlDiffs} 件`,
    `- 対照の基準の発言の extra: 原文 ${rows[0].raw.extra.length} 件・マスク後 ${rows[0].masked.extra.length} 件`,
    `- 差のあった発言: ${rows.filter((r) => r.diffs.length > 0).length} 件・説明できない差: ${all.filter((d) => d.why === "説明できない").length} 件`,
    ...[...count].sort().map(([k, v]) => `  - ${k}: ${v} 件`),
    "",
    "## ケースごとの ID（順位の順。原文 → マスク後）",
    "",
    `| ケース | 種類 | ${KINDS.join(" | ")} |`,
    `|---|---|${KINDS.map(() => "---|").join("")}`,
    ...rows.map((r) => `| ${r.c.name} | ${r.c.kind} | ${KINDS.map((k) => (JSON.stringify(r.raw[k]) === JSON.stringify(r.masked[k])
      ? `${list(r.raw[k])}（同じ）` : `${list(r.raw[k])} → ${list(r.masked[k])}`)).join(" | ")} |`),
    "",
    "## 差と区分",
    "",
    "| ケース | 種類 | 検索 | ID | 原文の順位 | マスク後の順位 | 区分 |",
    "|---|---|---|---|---|---|---|",
    ...rows.flatMap((r) => r.diffs.map((d) =>
      `| ${r.c.name} | ${r.c.kind} | ${d.kind} | ${name(d.id)} | ${d.raw ?? "-"} | ${d.masked ?? "-"} | ${d.why} |`)),
    "",
    "## 記憶",
    "",
    "| 別名 | ID | 場面 | 内容 |",
    "|---|---|---|---|",
    ...[...aliases].map(([id, m]) => `| ${m.alias} | ${id} | ${m.scene} | ${m.label} |`),
  ];
  console.log(lines.join("\n"));
  return controlDiffs > 0 ? 1 : 0;
}

const dir = mkdtempSync(join(tmpdir(), "isac-mask-search-"));
try {
  process.exitCode = await compare(dir, process.argv.slice(2));
} catch (e) {
  console.error(`比べられませんでした: ${e instanceof Incomparable ? e.message : (e?.stack ?? e)}`);
  process.exitCode = 2;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
