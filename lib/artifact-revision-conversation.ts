/**
 * One revision conversation per artifact.
 *
 * Feedback on an artifact used to start a conversation per comment (and per quick-start post), so several agents could
 * work on the same artifact at once and overwrite each other. Instead every ARTIFACT comment, reply and quick-start turn
 * lands in a single long-lived conversation, so one agent reads all the open feedback together and makes one edit.
 * `agent_runs` already allows at most one non-terminal run per conversation, which is the serialization.
 *
 * The id is a deterministic UUID: its primary key is the dedup. Two concurrent first comments compute the same id, one
 * insert wins and the other upserts onto it (advisory locks are not available on Aurora DSQL). It deliberately omits
 * the user, so the whole workspace shares it.
 */
import { createHash } from "node:crypto"

export function artifactRevisionConversationId(workspaceId: string, artifactId: string): string {
  const bytes = createHash("sha256").update(JSON.stringify(["compass:artifact-revision-conversation", workspaceId, artifactId])).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40 // version 4 layout
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // RFC 4122 variant
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const ARTIFACT_REVISION_TITLE_PREFIX = "Revisions"
