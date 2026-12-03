import { getArtifactStorage, getResearchArtifactStorage } from "@/lib/artifact-storage"
import { authorizeCron, cronAuthNotConfigured } from "@/lib/cron-auth"
import getPrisma from "@/lib/db"
import { getPublicFileStore } from "@/lib/storage/public-store"
import { sweepAbandonedAssets } from "@/lib/workspace-export/abandoned-assets"
import { importProviderIdentity } from "@/lib/workspace-export/provider-identity"
import { expectedPublicImportUrl } from "@/lib/workspace-export/public-import-asset"

export const runtime = "nodejs"
export const maxDuration = 300

export async function GET(request: Request) {
  if (cronAuthNotConfigured()) return Response.json({ error: "Cleanup is not configured" }, { status: 503 })
  if (!authorizeCron(request)) return Response.json({ error: "Unauthorized" }, { status: 401 })
  const result = await sweepAbandonedAssets(getPrisma(), store => {
    // The same identity function the import route reserves under, so no row is left "pending" by a mismatch.
    const identity = importProviderIdentity(store)
    if (store === "feedback") {
      return { ...identity, remove: key => getPublicFileStore().delete([expectedPublicImportUrl(identity, key)]) }
    }
    const provider = store === "artifact" ? getArtifactStorage() : getResearchArtifactStorage()
    return { ...identity, remove: key => provider.del(key) }
  })
  return Response.json(result, { headers: { "Cache-Control": "no-store" } })
}
