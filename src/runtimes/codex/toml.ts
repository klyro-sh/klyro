/** A string as TOML writes it: JSON's escapes are TOML's too, but TOML also refuses a bare DEL. */
export const tomlString = (text: string) => JSON.stringify(text).replaceAll("\x7f", "\\u007f");
