// The content type res.send() implies for a string it was given no header
// for depends on one question: does the text start with '{' or '[' after
// optional leading whitespace? This answers it as the regular expression
// /^\s*[{[]/ does - the same characters count as whitespace - by looking at
// the characters themselves: nearly every body answers at its first one, and
// a call into the regular expression engine per response cost more than the
// rest of send() put together.
export function startsLikeJson(text: string): boolean {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 123 /* { */ || c === 91 /* [ */) return true;
    if (c === 32 || (c >= 9 && c <= 13)) continue;
    if (c < 0xa0) return false;
    // The rest of what \s matches: the Unicode space separators, the two
    // line terminators above U+00FF, and the byte order mark.
    if (
      c === 0xa0 ||
      c === 0x1680 ||
      (c >= 0x2000 && c <= 0x200a) ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0x202f ||
      c === 0x205f ||
      c === 0x3000 ||
      c === 0xfeff
    ) {
      continue;
    }
    return false;
  }
  return false;
}
