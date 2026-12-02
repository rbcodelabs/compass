import { privateProviderIdentity } from "@/lib/artifact-storage"
import { configuredBlobStoreHostname } from "@/lib/feedback-attachments"
import { resolveStorageBackend } from "@/lib/storage/config"
import { s3ProviderIdentity } from "@/lib/storage/s3"
import type { ProviderIdentity } from "./asset-journal"

/**
 * The provider identity the import journal records for a store, and the one cleanup compares against before it removes
 * anything. The import route (reserve) and the cleanup cron (sweep) both call this, so a row can never be reserved under
 * one identity and swept under another, and "pending forever" cannot come from the two disagreeing.
 *
 * - `artifact` / `research`: the private store (`privateProviderIdentity`, which is S3-aware).
 * - `feedback`: the public store. Vercel Blob keeps its store host; S3 uses `<bucket>/public/`.
 */
export function importProviderIdentity(store: "artifact" | "research" | "feedback"): ProviderIdentity {
  if (store !== "feedback") return privateProviderIdentity(store)
  if (resolveStorageBackend() === "s3") return s3ProviderIdentity("feedback")
  return { provider: "blob", namespace: configuredBlobStoreHostname() }
}
