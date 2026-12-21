// Parse a raw query string ("a=1&b=2") into an object. Transport-neutral: the
// single canonical implementation for the Node http server and the Moro
// engine adapter, so req.query is identical on every transport.
//
// Semantics follow application/x-www-form-urlencoded (WHATWG):
//   - '+' decodes to a space in keys and values
//   - malformed percent-escapes never throw (the raw text is kept)
//   - a key without '=' yields '' ("?flag" -> { flag: '' })
//   - duplicate keys are last-wins
// The result inherits nothing (like node:querystring's), so a key named
// "__proto__" is stored as an own property instead of vanishing, and no key
// can be mistaken for something every object has.

function decodeComponent(component: string): string {
  const plusDecoded = component.indexOf('+') === -1 ? component : component.replace(/\+/g, ' ');
  if (plusDecoded.indexOf('%') === -1) return plusDecoded;
  try {
    return decodeURIComponent(plusDecoded);
  } catch {
    return plusDecoded;
  }
}

// One pass over the string, a substring per key and per value and nothing
// else: no array of pairs, no pair strings cut out only to be cut again. The
// two characters that need decoding are looked for once in the whole string
// rather than in every component, so a query with neither - most of them -
// is sliced and stored as is.
// What a parse returns: an object whose prototype is an empty object without a
// prototype of its own, which is how node:querystring builds its result. It
// inherits nothing, exactly as an Object.create(null) object does, but V8
// keeps it as an ordinary object with a shape, where Object.create(null) is a
// hash table from the start: the keys of one go in by a cached transition,
// are read back through an inline cache, and are enumerated from the shape's
// key list. Parsing "a=1&b=2" and reading both values in a for...in loop
// measured 240 ns with the hash table and 150 ns with this (Node.js 26).
const ParsedQuery = function ParsedQuery() {} as unknown as { new (): Record<string, string> };
ParsedQuery.prototype = Object.create(null);

export function parseRawQueryString(queryString: string): Record<string, string> {
  const result = new ParsedQuery();
  if (!queryString) return result;
  const len = queryString.length;
  let start = queryString.charCodeAt(0) === 63 /* ? */ ? 1 : 0;
  const encoded = queryString.indexOf('%') !== -1 || queryString.indexOf('+') !== -1;
  // The next '=' at or after `start`, found once and kept until a pair has
  // moved past it: looking it up per pair would rescan the rest of the
  // string for every pair that has none.
  let eq = queryString.indexOf('=', start);
  while (start < len) {
    let end = queryString.indexOf('&', start);
    if (end === -1) end = len;
    if (end > start) {
      if (eq !== -1 && eq < start) eq = queryString.indexOf('=', start);
      if (eq === -1 || eq > end) {
        const key = queryString.substring(start, end);
        result[encoded ? decodeComponent(key) : key] = '';
      } else {
        const key = queryString.substring(start, eq);
        const value = queryString.substring(eq + 1, end);
        if (encoded) result[decodeComponent(key)] = decodeComponent(value);
        else result[key] = value;
      }
    }
    start = end + 1;
  }
  return result;
}
