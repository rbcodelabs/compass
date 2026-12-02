import { AsyncLocalStorage } from "node:async_hooks"

/**
 * Deleting from S3 is possible only inside `runGuardedRelease`. The one caller is `lib/feedback-attachment-ownership.ts`, which
 * enters it after ownership, reference scan, environment, flag and budget checks have passed. Any other path that reaches an S3
 * delete (a best-effort cleanup, a script) finds the guard closed and gets `deletion-disabled`. A test fails if another module
 * imports this file.
 */
const guard = new AsyncLocalStorage<true>()

export function runGuardedRelease<T>(fn: () => Promise<T>): Promise<T> {
  return guard.run(true, fn)
}

export function insideGuardedRelease(): boolean {
  return guard.getStore() === true
}
