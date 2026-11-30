/** Ukrainian / Russian Cyrillic → Latin (official Ukrainian style, simplified) for logins and URL slugs. */
const TRANSLIT: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "h", ґ: "g", д: "d", е: "e", є: "ie", ж: "zh", з: "z", и: "y", і: "i", ї: "i", й: "i",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch",
  ш: "sh", щ: "shch", ь: "", ю: "iu", я: "ia", ы: "y", э: "e", ё: "io", ъ: "",
};

export function transliterate(text: string): string {
  return text.toLowerCase().split("").map((c) => TRANSLIT[c] ?? c).join("");
}

/** "Надувні костюми" → "naduvni-kostiumy"; empty result → fallback. */
export function slugify(text: string, fallback = "item"): string {
  const slug = transliterate(text).replace(/['’ʼ]/g, "").replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-+|-+$/g, "");
  return slug || fallback;
}
