import crypto from "node:crypto";

/**
 * "The same rendered text" — the coverage key for a line hold.
 *
 * A line hold exists because an assertion-scoped hold is defeated by two keystrokes: retract the held
 * seq, re-add the same sentence, and it is live again while the hold is still in the log. Covering
 * later assertions by the same author needs an *equality* test, and byte equality is the wrong one:
 * a reader cannot tell "Он дурак" from "Oн дурак" when one letter is Cyrillic, and adding a
 * fullwidth 'a' produces the same words on screen. Normalising for comparison (never for storage or
 * display) closes that hole without touching what anyone typed.
 *
 * The comparison is deliberately limited to this one question. It never rejects a line, never
 * rewrites text, never groups lines for a reader and is never consulted by anything except
 * "does this live line hold cover this assertion?".
 */
const CONFUSABLE = new Map(Object.entries({
  // Cyrillic → Latin
  "а": "a", "в": "b", "е": "e", "ё": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p",
  "с": "c", "т": "t", "у": "y", "х": "x", "і": "i", "ї": "i", "ј": "j", "ѕ": "s", "ԁ": "d",
  "һ": "h", "ӏ": "l", "ԛ": "q", "ԝ": "w", "ɡ": "g", "ѵ": "v", "ѡ": "w",
  // Greek → Latin
  "α": "a", "β": "b", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t",
  "υ": "u", "χ": "x", "ω": "w", "γ": "y", "ϲ": "c", "ϳ": "j",
}));

// Format characters, zero-width joiners, bidi controls and C0/C1 controls are invisible in every
// font: two strings differing only in them render identically.
const INVISIBLE = /[\p{Cf}\u0000-\u001F\u007F]/gu;

export function sameRenderedText(value) {
  let t = String(value ?? "").normalize("NFKC").replace(INVISIBLE, "");
  t = t.replace(/\s+/g, " ").trim().toLowerCase();
  if (!t) return "";
  let out = "";
  for (const ch of t) out += CONFUSABLE.get(ch) ?? ch;
  return out;
}

/** What a hold op stores instead of the text it covers: a digest, so the log cannot be read back. */
export function coverKey(value) {
  return crypto.createHash("sha256").update("td3:cover:" + sameRenderedText(value), "utf8").digest("hex");
}

/** True when two stored lines would look the same to a reader. */
export function sameRendered(a, b) {
  const x = sameRenderedText(a);
  return !!x && x === sameRenderedText(b);
}
