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

/** The answers in a fixed order, so the same answers always compare equal. */
function fingerprint(values) {
  return JSON.stringify(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function markSubmitted(values) {
  submitted = fingerprint(values);
  try {
    sessionStorage.setItem(KEY, submitted);
  } catch {
    // sessionStorage unavailable — remembered until the page is left
  }
}

/** Whether these very answers were submitted: any change makes them a new submission. */
export function isSubmitted() {
  return submitted !== null && submitted === fingerprint(getAllValues());
}
