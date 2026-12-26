import { parsePhoneNumberFromString } from 'libphonenumber-js';

/** « +228 90112233 » si le numéro existe dans le plan de numérotation de l’indicatif, sinon null. */
export function normalizePhone(value: unknown, dialCode?: string): string | null {
  if (typeof value !== 'string') return null;
  const phone = parsePhoneNumberFromString(value.trim(), {
    ...(dialCode ? { defaultCallingCode: dialCode.slice(1) } : {}),
    extract: false,
  });
  if (!phone?.isValid() || phone.ext) return null;
  const code = `+${phone.countryCallingCode}`;
  return dialCode && code !== dialCode
    ? null
    : `${code} ${phone.nationalNumber}`;
}

/** Numéro avec son indicatif (« + » ou « 00 »), ou numéro local du pays donné. */
export function parsePhone(value: unknown, dialCode = '+228'): string | null {
  const raw = String(value ?? '').trim().replace(/^00/, '+');
  return normalizePhone(raw, raw.startsWith('+') ? undefined : dialCode);
}
