import { getAllValues } from './stateManager.js';

// Which answers were submitted, so the same ones are not sent twice: each submission opens its own
// review entry. (A file of its own for the reason given in progress.js.)
const KEY = 'datalab-intake-submitted';

let submitted = load();

function load() {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** A short number for these answers, the same in any order: a second copy of the answers themselves
 *  is not kept. Two 32-bit hashes side by side, so a changed answer does not pass for the old one. */
function fingerprint(values) {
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

export function markSubmitted(values) {
  submitted = fingerprint(values);
  try {
    sessionStorage.setItem(KEY, submitted);
  } catch {
    // sessionStorage unavailable — remembered until the page is left
  }
}

/** Start Over: nothing of the submission stays behind. */
export function clearSubmitted() {
  submitted = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}

let sending = false;

/** A request is under way, whatever page the visitor is on meanwhile. */
export function isSending() {
  return sending;
}

export function setSending(value) {
  sending = value;
}

/** Whether these very answers were submitted: any change makes them a new submission. */
export function isSubmitted() {
  return submitted !== null && submitted === fingerprint(getAllValues());
}
