/** Strip control/format characters and bound length before showing untrusted text. */
export function displayText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 240);
}
