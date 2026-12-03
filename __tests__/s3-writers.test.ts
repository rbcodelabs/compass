/**
 * The upload surfaces on the S3 backend, with every provider call faked (aws-sdk-client-mock). Each describe block is one
 * surface; the first test of the file proves none of this is reachable without COMPASS_STORAGE_BACKEND=s3.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, DeleteObjectCommand } from "@aws-sdk/client-s3"
import { mockClient } from "aws-sdk-client-mock"
import { getAgentSessionStorage, agentSessionStorageConfigured, getCapabilityPackArtifactStorage, getArtifactStorage } from "@/lib/artifact-storage"
import { loadStagedArtifactUpload, prepareArtifactUpload, verifyArtifactUploadReceipt } from "@/lib/artifact-upload"
import { isOwnBrandingLogoUrl } from "@/lib/branding-logo"
import { isEmbedScreenshotUrl } from "@/lib/embed-screenshots"
import {
  prepareFeedbackAttachmentUpload,
  validateFeedbackAttachmentMetadata,
  verifyCompletedFeedbackUpload,
  verifyFeedbackUploadOwnership,
} from "@/lib/feedback-attachments"
import { feedbackAttachmentsAvailable, feedbackAttachmentsUnavailableReason, feedbackUploadReceiptSecret } from "@/lib/storage/availability"
import { createS3Storage } from "@/lib/storage/s3"
import { directUploadAvailable, prepareBundleUpload } from "@/lib/workspace-export/upload"
import { isPublicPath } from "@/lib/route-access"
import { uploadPreparationSchema } from "@/lib/rest/schemas"

const s3 = mockClient(S3Client)
const WS = "11111111-2222-3333-4444-555555555555"
const OTHER = "99999999-2222-3333-4444-555555555555"
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const routeUrl = (ws = WS, name = `${UUID}-a.png`) => `/api/files/public/feedback/${ws}/${name}`
const bytesBody = (b: Uint8Array) => ({ transformToByteArray: async () => b, transformToWebStream: () => new Response(b as BodyInit).body! }) as never

function s3Env() {
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
  vi.stubEnv("ARTIFACT_UPLOAD_RECEIPT_SECRET", "artifact-receipt-secret-for-tests")
  vi.stubEnv("FEEDBACK_UPLOAD_RECEIPT_SECRET", "feedback-receipt-secret-for-tests")
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "")
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-only-not-a-real-secret")
  vi.stubEnv("AWS_PROFILE", "")
  vi.stubEnv("AWS_SESSION_TOKEN", "")
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", "/dev/null")
  vi.stubEnv("AWS_CONFIG_FILE", "/dev/null")
  vi.stubEnv("VERCEL", "")
  vi.stubEnv("AWS_ROLE_ARN", "")
}
beforeEach(() => { s3.reset(); s3Env() })
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe("storage selection for the remaining private stores", () => {
  it("capability packs and agent sessions are S3 prefixes only when s3 is selected", async () => {
    s3.on(PutObjectCommand).resolves({})
    await getCapabilityPackArtifactStorage().put("capability-packs/sha256/x.json", new Uint8Array([1]), "application/json")
    await getAgentSessionStorage().put("c1/r1.jsonl", new Uint8Array([1]), "application/jsonl")
    expect(s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key)).toEqual(["capability-packs/sha256/x.json", "agent-sessions/c1/r1.jsonl"])
    expect(agentSessionStorageConfigured()).toBe(true)
    vi.stubEnv("COMPASS_S3_BUCKET", "")
    expect(agentSessionStorageConfigured()).toBe(false)
  })

  it("is unchanged by default: Blob tokens are demanded again", () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    vi.stubEnv("VERCEL", "1")
    vi.stubEnv("DATABASE_URL", "")
    vi.stubEnv("CAPABILITY_PACK_BLOB_READ_WRITE_TOKEN", "")
    vi.stubEnv("AGENT_SESSION_BLOB_READ_WRITE_TOKEN", "")
    expect(() => getCapabilityPackArtifactStorage()).toThrow("Private capability pack storage is not configured")
    expect(() => getAgentSessionStorage()).toThrow("Agent session storage is not configured")
    expect(agentSessionStorageConfigured()).toBe(false)
  })
})

describe("artifact HTML upload on S3", () => {
  const input = { workspaceId: WS, filename: "page.html", fileSize: 20 }

  it("prepare returns a presigned target and a receipt; with no secret nothing is issued", async () => {
    const prepared = await prepareArtifactUpload(input)
    expect(prepared).toMatchObject({ clientToken: "", backend: "s3", upload: { method: "PUT" }, access: "private", fileType: "text/html" })
    expect(prepared.pathname).toBe(`artifact-staging/${WS}/${prepared.uploadId}.html`)
    expect(verifyArtifactUploadReceipt(prepared.receipt, WS).fileSize).toBe(20)
    vi.stubEnv("ARTIFACT_UPLOAD_RECEIPT_SECRET", "")
    await expect(prepareArtifactUpload(input)).rejects.toThrow("Artifact direct uploads are not configured")
  })

  it("a staged upload is single use: the first commit claims it create-only, the second is refused, and nothing is deleted", async () => {
    const prepared = await prepareArtifactUpload(input)
    const html = new Uint8Array(20).fill(65)
    s3.on(GetObjectCommand).resolves({ Body: bytesBody(html) })
    s3.on(PutObjectCommand).resolves({})
    const storage = getArtifactStorage()
    const first = await loadStagedArtifactUpload(prepared.receipt, WS, storage)
    await first.claim()
    await first.discard()
    const claim = s3.commandCalls(PutObjectCommand)[0]!.args[0].input
    expect(claim).toMatchObject({ Key: `tmp/artifact-staging/${WS}/${prepared.uploadId}.html.claim`, IfNoneMatch: "*" })

    s3.on(PutObjectCommand).rejects(Object.assign(new Error("exists"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } }))
    const second = await loadStagedArtifactUpload(prepared.receipt, WS, storage)
    await expect(second.claim()).rejects.toThrow("already used")
    expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(0)
  })

  it("claim and discard are no-ops on a store with no claim (Blob, disk), and discard deletes there as before", async () => {
    const del = vi.fn(async () => undefined)
    const storage = { get: vi.fn(async () => new Uint8Array(20)), put: vi.fn(), del }
    const prepared = await prepareArtifactUpload(input)
    const staged = await loadStagedArtifactUpload(prepared.receipt, WS, storage as never)
    await staged.claim()
    expect(del).not.toHaveBeenCalled()
    await staged.discard()
    expect(del).toHaveBeenCalledWith(prepared.pathname)
  })
})

describe("workspace bundle upload on S3", () => {
  it("is available with a bucket and receipt secret even when DATABASE_URL is set; presigns the staging key under tmp/", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://x") // self-hosted: by default this would mean local disk
    expect(directUploadAvailable()).toBe(true)
    const prepared = await prepareBundleUpload({ organizationId: WS, userId: "u1", fileSize: 1000 })
    expect(prepared).toMatchObject({ clientToken: "", backend: "s3", upload: { headers: { "Content-Type": "application/zip" } } })
    expect(new URL((prepared as { upload: { url: string } }).upload.url).pathname).toMatch(new RegExp(`^/tmp/workspace-import-staging/${WS}/`))
    vi.stubEnv("ARTIFACT_UPLOAD_RECEIPT_SECRET", "")
    expect(directUploadAvailable()).toBe(false)
  })

  it("is unchanged by default (local disk rule applies)", () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    vi.stubEnv("DATABASE_URL", "postgres://x")
    vi.stubEnv("VERCEL", "")
    expect(directUploadAvailable()).toBe(false)
  })
})

describe("feedback attachment availability is explicit", () => {
  it("S3 names the missing setting", () => {
    expect(feedbackAttachmentsAvailable()).toBe(true)
    vi.stubEnv("FEEDBACK_UPLOAD_RECEIPT_SECRET", "")
    expect(feedbackAttachmentsAvailable()).toBe(false)
    expect(feedbackAttachmentsUnavailableReason()).toMatch(/FEEDBACK_UPLOAD_RECEIPT_SECRET.*required/)
    vi.stubEnv("FEEDBACK_UPLOAD_RECEIPT_SECRET", "x")
    vi.stubEnv("COMPASS_S3_BUCKET", "")
    expect(feedbackAttachmentsUnavailableReason()).toBe("COMPASS_S3_BUCKET is not set")
  })

  it("a Blob token is never accepted as the S3 receipt secret", () => {
    vi.stubEnv("FEEDBACK_UPLOAD_RECEIPT_SECRET", "")
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fixture_test")
    expect(feedbackUploadReceiptSecret()).toBeUndefined()
    expect(feedbackAttachmentsAvailable()).toBe(false)
  })

  it("by default only the Blob token matters, and it doubles as the receipt secret, as before", () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    vi.stubEnv("FEEDBACK_UPLOAD_RECEIPT_SECRET", undefined as unknown as string)
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "")
    expect(feedbackAttachmentsAvailable()).toBe(false)
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fixture_test")
    expect(feedbackAttachmentsAvailable()).toBe(true)
    expect(feedbackUploadReceiptSecret()).toBe("vercel_blob_rw_fixture_test")
  })
})

describe("feedback attachment upload on S3", () => {
  const file = { workspaceId: WS, filename: "shot.png", fileType: "image/png", fileSize: 4 }

  // The S3 branch of the prepare result: a presigned target and the app route.
  const prepareS3 = async () => (await prepareFeedbackAttachmentUpload(file)) as Awaited<ReturnType<typeof prepareFeedbackAttachmentUpload>> & { url: string }

  it("prepare mints a UUID key in this workspace's namespace, signs the receipt first and returns the app route", async () => {
    const prepared = await prepareS3()
    expect(prepared.pathname).toMatch(new RegExp(`^feedback/${WS}/${UUID.replace(/[0-9a-f]/g, "[0-9a-f]")}-shot.png$`))
    expect(prepared).toMatchObject({ clientToken: "", backend: "s3", url: `/api/files/public/${prepared.pathname}` })
    vi.stubEnv("FEEDBACK_UPLOAD_RECEIPT_SECRET", "")
    await expect(prepareFeedbackAttachmentUpload(file)).rejects.toThrow("Feedback direct uploads are not configured")
  })

  it("completion needs the object to exist with exactly the pinned type and length", async () => {
    const prepared = await prepareS3()
    const complete = () => verifyCompletedFeedbackUpload({ workspaceId: WS, url: prepared.url, receipt: prepared.receipt })
    s3.on(HeadObjectCommand).resolves({ ContentType: "image/png", ContentLength: 4 })
    await expect(complete()).resolves.toMatchObject({ url: prepared.url, fileType: "image/png", fileSize: 4 })
    expect(s3.commandCalls(HeadObjectCommand)[0]!.args[0].input.Key).toBe(`public/${prepared.pathname}`)
    for (const wrong of [{ ContentType: "image/jpeg", ContentLength: 4 }, { ContentType: "image/png", ContentLength: 5 }]) {
      s3.on(HeadObjectCommand).resolves(wrong)
      await expect(complete()).rejects.toThrow("does not match its receipt")
    }
    s3.on(HeadObjectCommand).rejects(Object.assign(new Error("gone"), { name: "NotFound", $metadata: { httpStatusCode: 404 } }))
    await expect(complete()).rejects.toThrow("does not match its receipt")
  })

  it("a receipt for one URL cannot complete another, another workspace's receipt is refused", async () => {
    const prepared = await prepareS3()
    s3.on(HeadObjectCommand).resolves({ ContentType: "image/png", ContentLength: 4 })
    await expect(verifyCompletedFeedbackUpload({ workspaceId: WS, url: routeUrl(WS, `${UUID}-other.png`), receipt: prepared.receipt })).rejects.toThrow("does not match its receipt")
    await expect(verifyCompletedFeedbackUpload({ workspaceId: OTHER, url: prepared.url, receipt: prepared.receipt })).rejects.toThrow("does not belong to this workspace")
    expect(() => verifyFeedbackUploadOwnership({ workspaceId: WS, url: routeUrl(WS, `${UUID}-other.png`), receipt: prepared.receipt })).toThrow("does not match its receipt")
    expect(verifyFeedbackUploadOwnership({ workspaceId: WS, url: prepared.url, receipt: prepared.receipt }).pathname).toBe(prepared.pathname)
  })

  it("metadata validation accepts only the feedback route shape, and only on S3", () => {
    const meta = (url: string) => ({ url, filename: "a.png", fileType: "image/png", fileSize: 4 })
    expect(validateFeedbackAttachmentMetadata(meta(routeUrl()))).toBe(true)
    expect(validateFeedbackAttachmentMetadata(meta(`/api/files/public/branding/${UUID}-logo.png`))).toBe(false)
    expect(validateFeedbackAttachmentMetadata(meta(`/api/files/public/embed-feedback/w/s/capture-${UUID}.png`))).toBe(false)
    expect(validateFeedbackAttachmentMetadata(meta(`https://evil.example${routeUrl()}`))).toBe(false)
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    expect(validateFeedbackAttachmentMetadata(meta(routeUrl()))).toBe(false)
  })
})

describe("embed screenshots and branding logos on S3", () => {
  const capture = (ws = "w1", src = "s1") => `/api/files/public/embed-feedback/${ws}/${src}/capture-${UUID}.jpg`

  it("embed: the route form is accepted only for the resolved source's own prefix", () => {
    expect(isEmbedScreenshotUrl(capture())).toBe(true)
    expect(isEmbedScreenshotUrl(capture(), { workspaceId: "w1", sourceId: "s1" })).toBe(true)
    expect(isEmbedScreenshotUrl(capture("w2", "s1"), { workspaceId: "w1", sourceId: "s1" })).toBe(false)
    expect(isEmbedScreenshotUrl(capture("w1", "s2"), { workspaceId: "w1", sourceId: "s1" })).toBe(false)
    expect(isEmbedScreenshotUrl(`/api/files/public/branding/${UUID}-logo.png`)).toBe(false)
    expect(isEmbedScreenshotUrl(routeUrl())).toBe(false)
  })

  it("embed: not accepted by default", () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    expect(isEmbedScreenshotUrl(capture())).toBe(false)
  })

  it("branding: only branding/ route keys", () => {
    expect(isOwnBrandingLogoUrl(`/api/files/public/branding/${UUID}-logo.png`)).toBe(true)
    expect(isOwnBrandingLogoUrl(routeUrl())).toBe(false)
    expect(isOwnBrandingLogoUrl(`https://evil.example/api/files/public/branding/${UUID}-logo.png`)).toBe(false)
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    expect(isOwnBrandingLogoUrl(`/api/files/public/branding/${UUID}-logo.png`)).toBe(false)
  })
})

describe("route access allowlist (the one unauthenticated route)", () => {
  it("lets exactly the minted key shapes through, and nothing else under /api/files", () => {
    expect(isPublicPath(`/api/files/public/feedback/${WS}/${UUID}-a.png`)).toBe(true)
    expect(isPublicPath(`/api/files/public/embed-feedback/w/s/capture-${UUID}.png`)).toBe(true)
    expect(isPublicPath(`/api/files/public/branding/${UUID}-logo.png`)).toBe(true)
    for (const path of [
      "/api/files", "/api/files/public", "/api/files/public/", `/api/files/public/artifacts/${WS}/a.html`,
      `/api/files/public/feedback/${WS}/photo.png`, `/api/files/public/feedback/${WS}/${UUID}-a.png?x=1`,
      `/api/files/public/feedback/${WS}/${UUID}-a%2e.png`, `/api/files/public/../x`, `/api/files/private/feedback/${WS}/${UUID}-a.png`,
      `/api/files/public/feedback/${WS}/${UUID.toUpperCase()}-a.png`,
    ]) expect(isPublicPath(path), path).toBe(false)
  })
})

describe("REST preparation shapes", () => {
  it("accept the S3 presigned target and an empty clientToken, and still accept a Blob response", () => {
    const base = { receipt: "r", pathname: "p", expiresAt: 1, attachmentId: "11111111-2222-4333-8444-555555555555" }
    expect(uploadPreparationSchema.safeParse({ ...base, clientToken: "tok" }).success).toBe(true)
    const s3Shape = { ...base, clientToken: "", backend: "s3", url: routeUrl(), upload: { method: "PUT", url: "https://x.example/k?sig=1", headers: { "If-None-Match": "*" } } }
    expect(uploadPreparationSchema.parse(s3Shape)).toEqual(s3Shape)
    expect(uploadPreparationSchema.safeParse({ ...s3Shape, upload: { ...s3Shape.upload, method: "POST" } }).success).toBe(false)
  })
})

describe("the S3 private store itself", () => {
  it("a claim needs a tmp/ staging path", async () => {
    await expect(createS3Storage("artifacts").claimStagedUpload("docs/x/images/a.png")).rejects.toThrow("Invalid upload staging path")
    expect(s3.calls()).toHaveLength(0)
  })
})
