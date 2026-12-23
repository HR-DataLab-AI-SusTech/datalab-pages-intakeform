// The id a set of answers is submitted under. When the bridge's reply is lost, the visitor presses
// Submit again; by the same id the bridge finds the first attempt instead of storing a second one.
// (A file of its own for the reason given in progress.js.)
const KEY = 'datalab-intake-attempt';

let ids = load(); // the answers' fingerprint -> their id

function load() {
  try {
    return JSON.parse(sessionStorage.getItem(KEY)) || {};
  } catch {
    return {};
  }
}

/** A short number for these answers, the same in any order: a second copy of the answers themselves
 *  is not kept. Two 32-bit hashes side by side, so a changed answer does not pass for the old one. */
export function fingerprint(values) {
  const text = JSON.stringify(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1)));
  let one = 0xdeadbeef;
  let two = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    one = Math.imul(one ^ code, 2654435761);
    two = Math.imul(two ^ code, 1597334677);
  }
  return `${(one >>> 0).toString(36)}-${(two >>> 0).toString(36)}-${text.length}`;
}

/** The same id for the same answers, also when they are changed and changed back. Undefined in a browser that cannot
 *  make one: the bridge then makes its own. */
export function submissionId(values) {
  const print = fingerprint(values);
  if (!ids[print]) {
    ids[print] = globalThis.crypto?.randomUUID?.();
    try {
      sessionStorage.setItem(KEY, JSON.stringify(ids));
    } catch {
      // sessionStorage unavailable — remembered until the page is left
    }
  }
  return ids[print];
}

export function clearAttempt() {
  ids = {};
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}
