// Ukrainian mobile and landline numbers in E.164: +380 and 9 digits. Used on the server and in the Mini App.

/** "067 123 45 67", "(067) 123-45-67", "380671234567", "+380 67 123 4567" → "+380671234567"; anything else → null. */
export function normalizeUaPhone(input: string): string | null {
  const digits = input.replace(/\D/g, "");
  let national: string | null = null;
  if (digits.length === 12 && digits.startsWith("380")) national = digits.slice(3);
  else if (digits.length === 11 && digits.startsWith("80")) national = digits.slice(2);
  else if (digits.length === 10 && digits.startsWith("0")) national = digits.slice(1);
  if (national === null || !/^[1-9]\d{8}$/.test(national)) return null;
  return `+380${national}`;
}
