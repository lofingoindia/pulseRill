// Typed 24-hour times. Phone number pads have no ":", so "930" and "0930"
// are accepted as well as "9:30" and "09:30", and normalised to "HH:MM".

/** Accepts H:MM, HH:MM, HMM and HHMM, hours 0–23. */
export const TIME_PATTERN = "([01]?[0-9]|2[0-3]):?[0-5][0-9]";
const time = new RegExp(`^(?:${TIME_PATTERN})$`);

/** "930" → "09:30"; a value that isn't a valid time is returned unchanged. */
export function normaliseTime(value: string): string {
  const trimmed = value.trim();
  if (!time.test(trimmed)) return value;
  const digits = trimmed.replace(":", "");
  return `${digits.slice(0, -2).padStart(2, "0")}:${digits.slice(-2)}`;
}
