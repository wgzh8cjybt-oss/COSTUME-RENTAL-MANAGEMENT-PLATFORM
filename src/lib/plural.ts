/** Ukrainian «доба» after a number: 1 доба, 2 доби, 5 діб; after «за» — «за 1 добу». */
export function dobyUk(n: number, afterZa = false): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return afterZa ? "добу" : "доба";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "доби";
  return "діб";
}
