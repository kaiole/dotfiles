import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { check, type Store } from "./store.ts";

export interface Location { cwd: string; checkout: string }

export function location(path: string): Location {
  const cwd = realpathSync(path);
  check(statSync(cwd).isDirectory(), "Expected a directory");
  let dir = cwd;
  while (!existsSync(join(dir, ".git"))) {
    if (dir === dirname(dir)) return { cwd, checkout: cwd };
    dir = dirname(dir);
  }
  return { cwd, checkout: dir };
}

export function verifyCheckout(expected: Location, current = location(expected.cwd)) {
  check(current.cwd === expected.cwd && current.checkout === expected.checkout,
    `Checkout changed at ${expected.cwd}; inspect before starting a new assignment`);
}

// A .git boundary can move even while a coordinator or worker holds its
// original reservation. Protect both roots until it stops. Only probe
// occupants nested inside the candidate checkout, never unrelated paths.
function occupies(writer: Location & { parallel: number }, checkout: string) {
  // A parallel opt-in applies only to the originally authorized checkout.
  if (writer.checkout === checkout) return !writer.parallel;
  if (writer.cwd !== checkout && !writer.cwd.startsWith(join(checkout, sep))) return false;
  try { return location(writer.cwd).checkout === checkout; }
  catch { return true; }
}

// One assignment may deliberately split files among its own workers.
export function workerCheckoutBusy(db: Store, checkout: string, assignment: string) {
  return db.all<Location & { parallel: number }>(`SELECT DISTINCT cwd,checkout,parallel FROM workers
    WHERE state IN ('starting','running') AND writable=1 AND assignment<>?`, assignment).some(w => occupies(w, checkout));
}

export function checkoutBusy(db: Store, checkout: string, assignment: string, worker = false) {
  // A human dialog releases thread capacity, but its answer can resume the
  // caller immediately. Do not lend that checkout to a headless writer.
  return workerCheckoutBusy(db, checkout, assignment) || db.all<Location & { parallel: number }>(
    `SELECT DISTINCT t.cwd,t.checkout,a.parallel FROM assignments a JOIN threads t ON a.thread=t.id
     WHERE (a.slot=1 OR (? AND a.wait='user')) AND a.id<>?`,
  Number(worker), assignment).some(w => occupies(w, checkout));
}
