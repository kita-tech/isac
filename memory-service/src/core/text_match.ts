// text_match.py の移植（挙動を変えない。test/golden.test.ts が、Python 版から作った正解データと順位・スコアを突き合わせる）。

export const MAX_TERMS = 40;
export const SUBTERM_WEIGHT = 0.5;
export const TAG_BONUS = 2.0;
export const COMMON_RATIO = 0.2;
export const COMMON_MIN_DOCS = 20;

const EN_STOPWORDS = new Set(
  ("a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or " +
    "please so that the then there this to was we what when where which who why will with you your").split(" "),
);

const TOKEN_RE =
  /(?<ascii>[0-9a-z][0-9a-z._\-/#]*[0-9a-z]|[0-9a-z])|(?<kata>[ァ-ヺー]+)|(?<kanji>[㐀-䶿一-鿿豈-﫿々〆]+)/gu;

export function normalize(text: string | null | undefined): string {
  return (text ?? "").normalize("NFKC").toLowerCase();
}

export function extractTerms(query: string): [string, number][] {
  const terms = new Map<string, number>();
  const add = (term: string, weight: number) => {
    if (terms.size >= MAX_TERMS && !terms.has(term)) return;
    terms.set(term, Math.max(weight, terms.get(term) ?? 0));
  };
  for (const m of normalize(query).matchAll(TOKEN_RE)) {
    const word = m[0];
    const g = m.groups!;
    if (g.ascii !== undefined) {
      if (word.length >= 2 && !EN_STOPWORDS.has(word)) add(word, 1.0);
      const parts = word.split(/[._\-/#]+/).filter((p) => p.length >= 2 && !EN_STOPWORDS.has(p));
      if (parts.length >= 2) for (const p of parts) add(p, SUBTERM_WEIGHT);
    } else if (g.kata !== undefined) {
      if (word.length >= 2 && word !== "ー".repeat(word.length)) add(word, 1.0);
    } else {
      if (word.length >= 2) add(word, 1.0);
      if (word.length >= 4) for (let i = 0; i < word.length - 1; i++) add(word.slice(i, i + 2), SUBTERM_WEIGHT);
    }
  }
  return [...terms.entries()];
}

export function rankDetailed<T>(
  items: T[],
  query: string,
  textOf: (it: T) => string,
  tagsOf: (it: T) => string[],
): [number, T, string[]][] {
  const terms = extractTerms(query);
  if (terms.length === 0 || items.length === 0) return [];
  const docs = items.map((it) => [normalize(textOf(it)), normalize((tagsOf(it) ?? []).join(" "))] as const);
  const n = docs.length;
  const df = new Map<string, number>();
  for (const [t] of terms) {
    let c = 0;
    for (const [body, tags] of docs) if (body.includes(t) || tags.includes(t)) c++;
    df.set(t, n >= COMMON_MIN_DOCS && c > n * COMMON_RATIO ? 0 : c);
  }
  const scored: [number, number, T, string[]][] = [];
  for (let idx = 0; idx < n; idx++) {
    const [body, tags] = docs[idx];
    let score = 0;
    const matched: string[] = [];
    for (const [term, weight] of terms) {
      const d = df.get(term)!;
      if (d === 0) continue;
      const idf = Math.log(1.0 + n / d);
      if (tags.includes(term)) {
        score += weight * idf * TAG_BONUS;
        matched.push(term);
      } else if (body.includes(term)) {
        score += weight * idf;
        matched.push(term);
      }
    }
    if (score > 0) scored.push([score, idx, items[idx], matched]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  return scored.map(([s, , it, m]) => [s, it, m]);
}
