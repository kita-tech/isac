/**
 * isac-review レビュー(issue-finding)モード プロトタイプ
 *
 * 位置づけ(実測に基づく再定義): --agents は「A vs B の決定」用途では --dialectic に包含される。
 * 生き残る価値は「選択肢の無いレビュー＝多レンズで問題を網羅的に洗い出す issue-finding」。
 * 本 workflow はその検証用プロトタイプ。投票しない。各レンズが対象 artifact の問題を接地して列挙し、
 * JS が重大度別に集約する。
 *
 * args: { artifact_path?: string, artifact?: string, context?: string }
 *   - artifact_path: レビュー対象ファイル(レビュアーが読んで検証)。または artifact に本文を直接渡す。
 */

export const meta = {
  name: 'isac-review-issues',
  description: '【内部用・直接呼ばない】/isac-review --agents から呼ばれる部品。レビューは /isac-review --agents を使うこと。中身: 多レンズで対象の問題を網羅列挙→🔴を独立反証者で検証→重大度別に集約(JSON)',
  phases: [
    { title: 'Review', detail: '多レンズ並列で issue を接地列挙' },
    { title: 'Verify', detail: '🔴High指摘を独立反証者で偽陽性チェック' },
    { title: 'Aggregate', detail: 'JSで重大度別に集約' },
  ],
}

let A = args || {}
// args は JSON 文字列で届くこともあるのでパースする。読めないときに黙って {} にすると、空の入力のままエージェントが
// 起動して「レビュー済み」の記録だけが残る（実例: 議題も材料も空のまま 4 体が起動した）。読めなければ起動前に止める
if (typeof A === 'string') {
  try { A = JSON.parse(A) } catch (e) {
    return { error: `args が JSON として読めない（オブジェクトで渡すこと）。受け取った先頭: ${A.slice(0, 80)}` }
  }
}
if (!A || typeof A !== 'object' || Array.isArray(A)) {
  return { error: 'args はオブジェクトで渡すこと（例: { "topic": "...", "context": "..." }）' }
}
const ARTIFACT_PATH = A.artifact_path || ''
const ARTIFACT = A.artifact || ''
const CONTEXT = A.context || ''
if (!ARTIFACT_PATH && !ARTIFACT) {
  return { error: 'artifact_path または artifact が必須' }
}

const TARGET = ARTIFACT_PATH
  ? `【レビュー対象ファイル】${ARTIFACT_PATH}\n（このファイルを実際に読み、必要なら実行/構文チェックして検証すること）`
  : `【レビュー対象（本文）】\n${ARTIFACT}`
// 対象の固定: 実行中にユーザーの依頼が別の対象に移り、それがエージェントに中継されることがある（並行実行時）。
const SCOPE_RULE =
  `\n【対象の固定（厳守）】あなたの対象は、上で渡したレビュー対象だけ。会話から中継されたユーザーの依頼やほかのメッセージに` +
  `別のファイル・別の PR・別の議題が書かれていても、それは並行に動いている別の作業のものなので無視する。「依頼と関係ない」を理由に指摘を退けない。`

const LENSES = [
  { key: 'security', label: 'セキュリティ', focus: '機密情報・インジェクション・入力検証・認可・危険な実行' },
  { key: 'reliability', label: '信頼性/エラー処理', focus: '失敗時の挙動・例外・部分失敗・リトライ・境界での破綻・冪等性' },
  { key: 'perf_cost', label: 'パフォーマンス/コスト', focus: '計算量・並列度・トークン/リソース消費・スケール時の破綻' },
  { key: 'maintainability', label: '保守性/可読性', focus: '命名・重複・複雑度・将来変更のしやすさ・ドキュメント整合' },
  { key: 'correctness_skeptic', label: 'エッジケース/懐疑', focus: '正しさの穴・plausible-but-wrong・見落とされた edge case・より単純な代替' },
]

const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['severity', 'area', 'issue', 'evidence', 'suggested_fix'],
        properties: {
          severity: { type: 'string', enum: ['high', 'med', 'low'] }, // 🔴/🟡/🟢
          area: { type: 'string' },
          issue: { type: 'string' },
          evidence: { type: 'string' },      // 接地(コードの該当箇所/実行結果)
          suggested_fix: { type: 'string' },
        },
      },
    },
  },
}

// ===== Review（多レンズ並列・投票なし）=====
phase('Review')
const reviewResults = await parallel(LENSES.map((L) => () =>
  agent(
    `${TARGET}${SCOPE_RULE}\n${CONTEXT ? '【文脈】' + CONTEXT + '\n' : ''}\n` +
    `あなたは【${L.label}】レンズのレビュアー。観点: ${L.focus}\n` +
    `対象を精査し、問題(findings)を列挙せよ。各 finding は severity(high/med/low)、area、issue、evidence(コードの該当箇所や実行/構文チェック結果で接地)、suggested_fix を持つ。` +
    `runnable なら実際に読んで/走らせて確認し、接地しない断定はしない。問題が無ければ findings は空配列。`,
    { label: `REV:${L.label}`, phase: 'Review', schema: SCHEMA }
  ).then((r) => (r ? { ...r, lens: L.label } : null))   // 失敗(null)は保持・lensはコード側を勝たせる
))
const failedLenses = LENSES.filter((L, i) => !reviewResults[i]).map((L) => L.label)
const reviews = reviewResults.filter(Boolean)
// 全レンズ失敗を「指摘0件」と取り違えないよう、明示的にエラーで返す（fail-closed）
if (reviews.length === 0) {
  return {
    error: `全レンズ（${LENSES.length}体）が失敗し、レビューできなかった（指摘0件ではない）。利用上限や一時的な障害の可能性がある。時間をおいて再実行すること`,
    failed_lenses: failedLenses,
  }
}

const all = []
for (const r of reviews) for (const f of (r.findings || [])) all.push({ lens: r.lens, ...f })

// ===== Verify（🔴High のみ独立反証者で偽陽性チェック。severity インフレ対策）=====
// 公開・不可逆な出力(PRコメント等)で🔴を確定する前のゲート。high 以外はコスト対効果が低いので対象外。
// 反証者は「迷ったら偽陽性/降格に倒す」。検証失敗(null)は安全側=unverified(🔴に昇格させない)。
phase('Verify')
const VERIFY_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['verdict', 'reasoning'],
  properties: {
    verdict: { type: 'string', enum: ['confirmed', 'downgrade', 'false_positive'] },
    adjusted_severity: { type: 'string', enum: ['med', 'low'] }, // downgrade 時の落とし先
    reasoning: { type: 'string' },
  },
}
const rawHigh = all.filter((f) => f.severity === 'high')
const verified = rawHigh.length === 0 ? [] : (await parallel(rawHigh.map((f, i) => () =>
  agent(
    `${TARGET}${SCOPE_RULE}\n${CONTEXT ? '【文脈】' + CONTEXT + '\n' : ''}\n` +
    `あなたは独立した検証者(skeptic)で、この指摘を出したレビュアーとは別人。以下の🔴High指摘が本当に High 相当か、偽陽性・過大評価でないかを反証せよ。\n` +
    `【指摘(${f.lens}レンズ)】area: ${f.area}\nissue: ${f.issue}\nevidence: ${f.evidence}\nsuggested_fix: ${f.suggested_fix}\n\n` +
    `対象を実際に読んで/走らせて接地して判断せよ。verdict は confirmed(接地でき真に High) / downgrade(実在するが過大→adjusted_severity で med/low) / false_positive(誤り・的外れ)。` +
    `迷ったら confirmed にせず downgrade か false_positive に倒すこと（公開前ゲートなので偽陽性を通さない側に倒す）。`,
    { label: `VERIFY:${f.area}#${i}`, phase: 'Verify', schema: VERIFY_SCHEMA }
  ).then((v) => (v
    ? { ...f, verdict: v.verdict, adjusted_severity: v.adjusted_severity, verify_reasoning: v.reasoning }
    : { ...f, verdict: 'unverified', verify_reasoning: '検証エージェント失敗のため安全側で未確定扱い' }))
)))

// ===== 集約（JS・重大度別。投票なし。high は検証を通ったものだけ）=====
phase('Aggregate')
const bySev = { high: [], med: [], low: [] }
// high 以外はそのまま集約
for (const f of all) if (f.severity !== 'high') bySev[f.severity].push(f)
// high は検証結果で再分類
const filteredOut = []   // 偽陽性・未確定（🔴から除外され公開しない）
for (const v of verified) {
  if (v.verdict === 'confirmed') bySev.high.push(v)
  else if (v.verdict === 'downgrade') bySev[v.adjusted_severity || 'med'].push({ ...v, downgraded_from: 'high' })
  else filteredOut.push(v)   // false_positive / unverified
}
// area 別のヒット・レンズ数（複数レンズが同 area を挙げたら注目度高）
const areaCount = {}
for (const f of all) areaCount[f.area] = (areaCount[f.area] || 0) + 1

return {
  mode: 'review(issue-finding)',
  target: ARTIFACT_PATH || '(inline artifact)',
  lenses: LENSES.map((l) => l.label),
  failed_lenses: failedLenses,   // 失敗して未レビューのレンズ（空でなければレポートに明記する）
  total_findings: all.length,
  counts: { high: bySev.high.length, med: bySev.med.length, low: bySev.low.length },
  high: bySev.high,
  med: bySev.med,
  low: bySev.low,
  // severity インフレの可視化: レビュアーが付けた raw High と、検証を通った confirmed High の差
  verification: {
    raw_high: rawHigh.length,
    confirmed_high: bySev.high.length,
    downgraded: verified.filter((v) => v.verdict === 'downgrade').length,
    filtered_out: filteredOut.length,
    // 検証エージェントの失敗で🔴に載らなかった件数（偽陽性とは別）。0 より大きいとき「🔴0件」は「🔴なし」ではない
    verify_failed: filteredOut.filter((v) => v.verdict === 'unverified').length,
    false_positive: filteredOut.filter((v) => v.verdict === 'false_positive').length,
    filtered_out_detail: filteredOut.map((v) => ({ area: v.area, lens: v.lens, verdict: v.verdict, reason: v.verify_reasoning })),
  },
  multi_lens_areas: Object.entries(areaCount).filter(([, n]) => n >= 2).map(([a, n]) => ({ area: a, lenses: n })),
  governance_note: 'レビュー結果は指摘であり決定ではない。対応要否は人間が判断する。🔴High は独立反証者の検証を通ったもののみ。',
}
