import { getAllValues } from './stateManager.js';
import { fingerprint } from './attempt.js';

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
