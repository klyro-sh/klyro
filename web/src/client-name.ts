/** What shows nothing, or only a gap: default-ignorable, format and control characters, every space but the plain one, and letters and symbols drawn blank. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\p{Zs}\u2800\u{16FE4}\u{1D159}\u{13441}\u{13442}]/gu;

/** The client's name with each unseen character as its code point, written as the server writes those it escapes; undefined when nothing of it is visible. */
export function shownName(name: string | undefined): string | undefined {
  if (name === undefined || name.replace(UNSEEN, "").trim() === "") return undefined;
  return name.replace(UNSEEN, (char) => {
    if (char === " ") return char;
    const code = (char.codePointAt(0) ?? 0).toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
  });
}
