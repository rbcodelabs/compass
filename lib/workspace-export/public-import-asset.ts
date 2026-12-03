import { publicFileUrl } from "@/lib/public-file-keys"
import type { ProviderIdentity } from "./asset-journal"
import type { BlobAdapters } from "./blobs"
import type { ImportOptions } from "./import"

/**
 * The location a public import asset must be returned at, derived from the provider identity and the reserved key.
 * Vercel Blob stores a public file at `https://<store host>/<key>`; S3 stores it as the app-relative route for that key.
 * Comparing against this (not against a Blob host) is what keeps the check valid for every provider.
 */
export function expectedPublicImportUrl(identity: ProviderIdentity, physical: string): string {
  if (identity.provider === "s3") return publicFileUrl(physical)
  const expected = new URL("https://" + identity.namespace)
  expected.pathname = "/" + physical
  return expected.href
}

export async function copyPublicImportAsset(
  blobs: Pick<BlobAdapters, "putPublic" | "fetchPublic">,
  journal: NonNullable<ImportOptions["journal"]>,
  logical: string, bytes: Uint8Array, contentType: string, identity: ProviderIdentity,
  providerIO: NonNullable<ImportOptions["providerIO"]> = io => io(),
): Promise<string> {
  const physical = await journal.reserve("feedback", logical, bytes)
  const expected = expectedPublicImportUrl(identity, physical)
  const url = await providerIO(() => blobs.putPublic(physical, bytes, contentType))
  if (url !== expected) throw new Error("Public import asset location differs from the reservation")
  const stored = await providerIO(() => blobs.fetchPublic(url))
  if (!stored || !Buffer.from(bytes).equals(stored.bytes)) throw new Error("Public import asset verification failed")
  await journal.verify("feedback", logical, physical)
  return url
}
