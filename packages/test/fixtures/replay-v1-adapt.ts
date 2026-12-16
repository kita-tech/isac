// 3A の台本（tests/replay/scenarios/*.json）を v1 で流せるように補う対応表（Phase 3C Task 14。試験コードの中だけ）。
// 台本・基準データ・製品の検証は変えない。補うのはこの表の行だけで、表に無い手順・スタブは補わない（欠けたまま流す）。
// キーは (台本, 手順)。スタブの行は、その手順の stub（手順に無ければ台本全体の stub = SCENARIO_STUB）に当てる。
// どの行も「すでにある値を上書きしない」（ある値に当てようとしたら例外）。

/** 台本全体の stub を指す手順の名前（台本の手順の id には無い値）。 */
export const SCENARIO_STUB = "(台本の stub)";

export type AdaptKind =
  /** UserPromptSubmit・Stop の入力に permission_mode を足し、試行記録・Stop の登録・入口を「確認済みの組」にする */
  | "combo"
  /** find の応答の行に review_flag:null を足す */
  | "find-review-flag"
  /** 現行の POST /context の応答: 無い層を空の配列、層の行に headline:null、my_todos の行に review_flag:null を足す */
  | "context-current"
  /** 旧版の GET /context の応答（互換 GET）: 無い層を空の配列にする（行の headline・review_flag は互換の検証が補う） */
  | "context-compat-layers"
  /** GET /memory/{id} の応答の行に、ターン付き read が検証する項目を足す */
  | "read-row"
  /** isac-curl による read を、ターン付きの read（op:"read"）に置き換える */
  | "read-cli";

export type AdaptRow = { scenario: string; step: string; kind: AdaptKind; reason: string };

/** 試験用の確認済みの組（3C の組は 3 項目の合成データ）。 */
export const COMBO = { permissionMode: "acceptEdits", style: "heredoc", entry: "path" } as const;

const OMIT = "3A の台本の省略";
const R_COMBO = `${OMIT}。3A の台本は UserPromptSubmit・Stop のすべてで permission_mode が無い（baseline.log）。確認済みの組で index を再現する手順にだけ、合成のモードと試行記録・Stop の登録・入口を補う`;
const R_FIND = `${OMIT}。find の行に review_flag が無い（補わなければ製品の検証で INVALID_RESPONSE）。現行の find の応答は review_flag を必ず持つ`;
const R_CONTEXT = `${OMIT}。現行の POST /context は 4 層と my_todos を必ず返し、行は headline・review_flag を持つ（project_decisions[0].headline が 7 台本すべてで無い）。無い層は空の配列、headline・review_flag は null で補う。my_todos は台本の合成済みの todo を保つ（空の配列に替えない）: owner の無い POST /context/replay で todo の文が出る手順が 21 件あり、一律に空にすると todo だけの試験が消える。owner の有無で my_todos が変わる規則（匿名で git の email が無ければ my_todos:[]）は、再生ではなく Task 6 の owner-my-todos-stub で試す（owner の規則は Task 6）`;
const R_COMPAT = `${OMIT}。旧版（00cc84f）の GET /context も 4 層を返す。無い層だけを空の配列で補う（行の headline・review_flag・my_todos の欠落は互換の検証がそのまま補うので、ここでは補わない）`;
const R_READ_ROW = `${OMIT}。現行の GET /memory/{id} は scope・scope_id・type・revision・review_flag・deprecated・provisional を返す（ターン付き read はこれを検証する）`;
const R_READ_CLI = `${OMIT}ではなく呼び方の置き換え。R132〜R135 の isac-curl による read を、IF-01 のターン付きの read（同じ id と印）に対応させる`;

const combo = (scenario: string, steps: string[]): AdaptRow[] => steps.map((step) => ({ scenario, step, kind: "combo", reason: R_COMBO }));

/**
 * 対応表。スタブの行は、比べる手順でその時点に効いている stub にだけ当てる（手順の stub は次に置き換わるまで続く）。
 * - failures: 台本の stub は prompt-ok、slow-index の stub は slow-index、slow-index-stop の stub は prompt-lock 以降（find-before-unwritable を含む）
 * - turn-flow: 台本の stub は prompt-1〜prompt-3・find-hits・read、prompt-4 の stub は prompt-4・find-1、find-2 の stub は find-2・prompt-5
 *   （send-rejected の stub は prompt-4 の前に置き換わるので、比べる手順には効かない）
 */
export const ADAPT_TABLE: readonly AdaptRow[] = [
  // ---- 組（index を再現する手順だけ） ----
  ...combo("failures", [
    "prompt-ok", "down-prompt", "down-stop", "old-index", "old-index-stop", "auth-index", "auth-index-stop", "slow-index", "slow-index-stop", "prompt-lock",
    "stop-locked", "before-unwritable", "stop-before-unwritable", "unwritable-prompt", "unwritable-stop", "restore-writable",
  ]),
  ...combo("prompt-kinds", ["human", "notification", "human-2", "empty", "status"]),
  ...combo("isac-status-direct", ["status-index"]),
  ...combo("session-lifecycle", [
    "prompt-1", "stop-1", "prompt-after-resume", "stop-after-resume", "prompt-after-compact", "stop-after-compact",
    "prompt-after-clear", "stop-after-clear", "prompt-after-startup",
  ]),
  ...combo("turn-flow", ["prompt-1", "stop-1", "prompt-2", "stop-2a", "stop-2b", "prompt-3", "stop-3", "prompt-4", "prompt-5"]),
  ...combo("turn-flow-skip", ["prompt-1", "stop-1"]),
  // ---- find の行の review_flag ----
  { scenario: "failures", step: "slow-index-stop", kind: "find-review-flag", reason: R_FIND },
  { scenario: "session-lifecycle", step: SCENARIO_STUB, kind: "find-review-flag", reason: R_FIND },
  { scenario: "turn-flow", step: SCENARIO_STUB, kind: "find-review-flag", reason: R_FIND },
  { scenario: "turn-flow", step: "find-2", kind: "find-review-flag", reason: R_FIND },
  { scenario: "turn-flow-skip", step: SCENARIO_STUB, kind: "find-review-flag", reason: R_FIND },
  // ---- 現行の POST /context の応答 ----
  { scenario: "failures", step: SCENARIO_STUB, kind: "context-current", reason: R_CONTEXT },
  { scenario: "failures", step: "slow-index", kind: "context-current", reason: R_CONTEXT },
  { scenario: "failures", step: "slow-index-stop", kind: "context-current", reason: R_CONTEXT },
  { scenario: "isac-status-direct", step: SCENARIO_STUB, kind: "context-current", reason: R_CONTEXT },
  { scenario: "prompt-kinds", step: SCENARIO_STUB, kind: "context-current", reason: R_CONTEXT },
  { scenario: "session-lifecycle", step: SCENARIO_STUB, kind: "context-current", reason: R_CONTEXT },
  { scenario: "turn-flow", step: SCENARIO_STUB, kind: "context-current", reason: R_CONTEXT },
  { scenario: "turn-flow", step: "prompt-4", kind: "context-current", reason: R_CONTEXT },
  { scenario: "turn-flow", step: "find-2", kind: "context-current", reason: R_CONTEXT },
  { scenario: "turn-flow-skip", step: SCENARIO_STUB, kind: "context-current", reason: R_CONTEXT },
  // ---- 旧版の互換 GET の層 ----
  { scenario: "failures", step: "old-summary", kind: "context-compat-layers", reason: R_COMPAT },
  // ---- read ----
  { scenario: "turn-flow", step: SCENARIO_STUB, kind: "read-row", reason: R_READ_ROW },
  { scenario: "turn-flow", step: "read", kind: "read-cli", reason: R_READ_CLI },
];

// ---- 当て方（台本の JSON をそのまま扱う） ----

type Json = Record<string, unknown>;
const isRec = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** 無い項目だけを足す。すでにあれば例外（台本の値を上書きしない）。 */
function addField(o: Json, key: string, value: unknown, where: string): void {
  if (key in o) throw new Error(`対応表は台本の値を上書きしない: ${where}.${key}`);
  o[key] = value;
}

const LAYERS = ["global_knowledge", "team_knowledge", "project_decisions", "project_recent"] as const;

function rulesOf(scenario: Json, step: string): Json[] {
  if (step === SCENARIO_STUB) {
    if (!Array.isArray(scenario.stub)) throw new Error(`台本 ${String(scenario.name)} に stub が無い`);
    return scenario.stub as Json[];
  }
  const st = (scenario.steps as Json[]).find((s) => s.id === step);
  if (!st) throw new Error(`台本 ${String(scenario.name)} に手順 ${step} が無い`);
  if (!Array.isArray(st.stub)) throw new Error(`手順 ${String(scenario.name)}:${step} に stub が無い`);
  return st.stub as Json[];
}

function onlyRule(rules: Json[], method: string, prefix: string, status: number, where: string): Json {
  const hit = rules.filter((r) => r.method === method && r.path_prefix === prefix && r.status === status);
  if (hit.length !== 1) throw new Error(`${where} に ${method} ${prefix} ${status} の規則がちょうど 1 つ無い（${hit.length}）`);
  const body = hit[0].body;
  if (!isRec(body)) throw new Error(`${where} の ${method} ${prefix} の本文が JSON のオブジェクトでない`);
  return body;
}

/** 1 行を当てる（scenario は複製に当てること）。 */
function applyRow(scenario: Json, row: AdaptRow): void {
  const where = `${row.scenario}:${row.step}`;
  switch (row.kind) {
    case "combo": {
      const st = (scenario.steps as Json[]).find((s) => s.id === row.step);
      if (!st) throw new Error(`手順が無い: ${where}`);
      if (st.event !== "UserPromptSubmit" && st.event !== "Stop") throw new Error(`組は UserPromptSubmit・Stop だけ: ${where}`);
      if (!isRec(st.input)) throw new Error(`入力が無い: ${where}`);
      addField(st.input, "permission_mode", COMBO.permissionMode, `${where}.input`);
      addField(st, "v1Combo", true, where);
      return;
    }
    case "find-review-flag": {
      const body = onlyRule(rulesOf(scenario, row.step), "POST", "/context/replay/find", 200, where);
      let n = 0;
      for (const k of ["scene", "extra"]) {
        const rows = body[k];
        if (!Array.isArray(rows)) throw new Error(`find の ${k} が配列でない: ${where}`);
        for (const r of rows) {
          if (!isRec(r)) throw new Error(`find の行がオブジェクトでない: ${where}`);
          if (!("review_flag" in r)) { addField(r, "review_flag", null, `${where}.find`); n++; }
        }
      }
      if (n === 0) throw new Error(`補う行が無い（表から外す）: ${where}`);
      return;
    }
    case "context-current": {
      const body = onlyRule(rulesOf(scenario, row.step), "POST", "/context/", 200, where);
      let n = 0;
      const add = (o: Json, k: string, v: unknown, w: string) => { addField(o, k, v, w); n++; };
      for (const l of LAYERS) {
        if (!(l in body)) add(body, l, [], `${where}.context`);
        const rows = body[l];
        if (!Array.isArray(rows)) throw new Error(`層 ${l} が配列でない: ${where}`);
        for (const r of rows) {
          if (!isRec(r)) throw new Error(`層の行がオブジェクトでない: ${where}`);
          if (!("headline" in r)) add(r, "headline", null, `${where}.${l}`);
          if (!("review_flag" in r)) add(r, "review_flag", null, `${where}.${l}`);
        }
      }
      if (!Array.isArray(body.my_todos)) throw new Error(`my_todos が配列でない（台本の todo を保つ）: ${where}`);
      for (const r of body.my_todos) {
        if (!isRec(r) || typeof r.id !== "string" || typeof r.content !== "string") throw new Error(`my_todos の行が不正: ${where}`);
        if (!("review_flag" in r)) add(r, "review_flag", null, `${where}.my_todos`);
      }
      if (n === 0) throw new Error(`補う行が無い（表から外す）: ${where}`);
      return;
    }
    case "context-compat-layers": {
      const body = onlyRule(rulesOf(scenario, row.step), "GET", "/context/", 200, where);
      const missing = LAYERS.filter((l) => !(l in body));
      if (missing.length === 0) throw new Error(`補う行が無い（表から外す）: ${where}`);
      for (const l of missing) addField(body, l, [], `${where}.compat`);
      return;
    }
    case "read-row": {
      const body = onlyRule(rulesOf(scenario, row.step), "GET", "/memory/", 200, where);
      const add: Json = {
        scope: "project", scope_id: "replay", type: "knowledge", revision: 1, review_flag: null, deprecated: false, provisional: false,
      };
      for (const [k, v] of Object.entries(add)) addField(body, k, v, `${where}.read`);
      return;
    }
    case "read-cli": {
      const st = (scenario.steps as Json[]).find((s) => s.id === row.step);
      if (!st || !Array.isArray(st.cli) || st.cli[0] !== "isac-curl") throw new Error(`isac-curl の手順でない: ${where}`);
      addField(st, "v1Read", true, where);
      return;
    }
  }
}

/** 台本の複製に、その台本の対応表の行をすべて当てる（台本そのものは変えない）。 */
export function adaptScenario<T>(scenario: T, table: readonly AdaptRow[] = ADAPT_TABLE): T {
  const copy = structuredClone(scenario) as unknown as Json;
  for (const row of table) if (row.scenario === copy.name) applyRow(copy, row);
  return copy as unknown as T;
}
