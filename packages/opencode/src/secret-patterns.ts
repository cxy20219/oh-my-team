/**
 * Shared best-effort secret/token detector. This is a heuristic prompt-safety
 * filter, not a security boundary; callers must still avoid persisting secrets.
 */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[a-z0-9]{16,}\b/i,
  /\bghp_[a-z0-9]{20,}\b/i,
  /\bxox[baprs]-[a-z0-9-]{10,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /BEGIN [A-Z ]*PRIVATE KEY/i,
  /\bpassword\s*[:=]\s*\S+/i,
  /\bbearer\s+[a-z0-9._-]{10,}\b/i,
  /\bapi[_-]?key\s*[:=]\s*\S+/i,
  /\bsecret\s*[:=]\s*\S+/i,
  /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:/]+:[^\s@]+@/i,
  /\beyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\b/i,
];

export function containsSecretText(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}
