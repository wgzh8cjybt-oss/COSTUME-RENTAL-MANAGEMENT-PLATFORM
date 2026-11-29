/**
 * Normalizes a Ukrainian phone number to E.164 "+380XXXXXXXXX".
 * Accepts "+380 67 123 45 67", "380671234567", "0671234567", "(067) 123-45-67".
 * Returns null when the input is not a Ukrainian number.
 */
export function normalizeUaPhone(input: string): string | null {
  const digits = input.replace(/[\s()\-.]/g, "");
  let national: string | null = null;
  if (/^\+380\d{9}$/.test(digits)) national = digits.slice(4);
  else if (/^380\d{9}$/.test(digits)) national = digits.slice(3);
  else if (/^0\d{9}$/.test(digits)) national = digits.slice(1);
  if (national === null || national.startsWith("0")) return null;
  return `+380${national}`;
}
