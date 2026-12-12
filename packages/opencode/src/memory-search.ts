import type { MemoryEntry } from "@oh-my-team/core";

/**
 * Light BM25 ranking for topic entries. The corpus is tiny (<= a few hundred
 * entries), so this runs in memory. Chinese has no spaces: Han runs are split
 * into 2-grams so two-character words match without a dictionary.
 */
const K1 = 1.2;
const B = 0.75;

const STOP_SHORT = new Set([
  "am", "an", "as", "at", "be", "by", "do", "he", "if", "in", "is", "it",
  "me", "my", "no", "of", "on", "or", "so", "to", "up", "us", "we", "you",
]);

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "these", "those",
  "are", "was", "were", "been", "being", "have", "has", "had", "will", "would",
  "could", "should", "shall", "must", "can", "may", "might", "not", "but", "nor",
  "yet", "than", "then", "into", "onto", "upon", "over", "under", "between",
  "through", "during", "before", "after", "above", "below", "about", "against",
  "because", "while", "where", "when", "what", "which", "who", "whom", "whose",
  "why", "how", "they", "them", "their", "there", "here", "your", "yours",
  "our", "ours", "her", "hers", "his", "its", "she", "him", "each", "every",
  "both", "few", "more", "most", "other", "some", "such", "only", "own", "same",
  "too", "very", "just", "also",
]);

const STOP_HAN_SINGLE = new Set(
  "的了在是我有和就不人都一个上也很到说要去你会着没看好这那他她它吗呢吧啊哦嗯把被让给用从对为与及或但而之以于中下大小多少日月年".split(
    "",
  ),
);

function stemWord(word: string): string {
  if (word.length <= 4 || !/^[a-z]+$/.test(word)) return word;
  if (word.endsWith("ies") && word.length >= 6) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ing") && word.length >= 6) return word.slice(0, -3);
  if (word.endsWith("ed") && word.length >= 5) return word.slice(0, -2);
  if (word.endsWith("es") && word.length >= 5 && /(?:sh|ch|x|z|s)es$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) {
    return word.slice(0, -1);
  }
  return word;
}

/** Tokens for one memory entry or query. */
export function memoryWords(text: string): string[] {
  const lower = text.toLowerCase();
  const words = new Set<string>();
  const nonCjk = lower.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu, " ");
  for (const token of nonCjk.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (/\p{L}/u.test(token)) {
      if (token.length >= 3) {
        if (!STOP_WORDS.has(token)) words.add(stemWord(token));
      } else if (token.length === 2 && !STOP_SHORT.has(token)) {
        words.add(token);
      }
    } else if (token.length >= 2) {
      words.add(token);
    }
  }
  for (const run of lower.match(/\p{Script=Han}+/gu) ?? []) {
    if (run.length >= 2) {
      for (let at = 0; at + 1 < run.length; at += 1) {
        words.add(run.slice(at, at + 2));
      }
    } else if (!STOP_HAN_SINGLE.has(run)) {
      words.add(run);
    }
  }
  return [...words];
}

export interface RankedTopic {
  entry: MemoryEntry;
  score: number;
  hits: number;
}

/** Rank topic entries (resident entries are ignored). */
export function rankTopicEntries(
  entries: MemoryEntry[],
  query: string,
): RankedTopic[] {
  const asked = new Set(memoryWords(query));
  if (asked.size === 0) return [];
  const docs = entries
    .filter((entry) => Boolean(entry.topic))
    .map((entry) => ({
      entry,
      words: memoryWords(`${entry.topic ?? ""} ${entry.text}`),
      hits: [] as string[],
    }));
  if (docs.length === 0) return [];
  const average =
    docs.reduce((sum, doc) => sum + doc.words.length, 0) / docs.length;
  const seenIn = new Map<string, number>();
  for (const doc of docs) {
    for (const word of doc.words) {
      if (!asked.has(word)) continue;
      doc.hits.push(word);
      seenIn.set(word, (seenIn.get(word) ?? 0) + 1);
    }
  }
  const idf = (word: string): number => {
    const df = seenIn.get(word) ?? 0;
    return Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
  };
  return docs
    .flatMap((doc) => {
      if (doc.hits.length === 0) return [];
      const norm = K1 * (1 - B + (B * doc.words.length) / Math.max(average, 1));
      const score = doc.hits.reduce(
        (sum, word) => sum + (idf(word) * (K1 + 1)) / (1 + norm),
        0,
      );
      return [{ entry: doc.entry, score, hits: doc.hits.length }];
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.entry.added.localeCompare(a.entry.added) ||
        a.entry.id.localeCompare(b.entry.id),
    );
}

/**
 * The entries the automatic recall injects: at most `max` topics and
 * `maxChars` characters of entry text. A too-long entry does not block
 * shorter ones after it.
 */
export function recallTopicEntries(
  entries: MemoryEntry[],
  query: string,
  max = 5,
  maxChars = 2_000,
): MemoryEntry[] {
  const picked: MemoryEntry[] = [];
  let used = 0;
  for (const hit of rankTopicEntries(entries, query)) {
    const size = Array.from(hit.entry.text).length;
    if (used + size > maxChars) continue;
    picked.push(hit.entry);
    used += size;
    if (picked.length >= max) break;
  }
  return picked;
}
