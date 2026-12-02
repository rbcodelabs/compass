import { describe, expect, it } from "vitest"
import { isPublicFileKey, parsePublicFileUrl, publicFileUrl } from "@/lib/public-file-keys"

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const WS = "11111111-2222-3333-4444-555555555555"

describe("isPublicFileKey", () => {
  it.each([
    `feedback/${WS}/${UUID}-photo.png`,
    `feedback/cm9abc_DEF-1/${UUID}-a.b-c_d.pdf`,
    `embed-feedback/ws1/src1/capture-${UUID}.jpg`,
    `embed-feedback/ws1/src1/capture-${UUID}.webp`,
    `branding/${UUID}-logo.png`,
  ])("accepts %s", (key) => expect(isPublicFileKey(key)).toBe(true))

  it.each([
    "", "feedback", `feedback/${WS}/photo.png`, `feedback/${WS}/${UUID}`,
    `feedback/${WS}/${UUID.toUpperCase()}-a.png`,
    `Feedback/${WS}/${UUID}-a.png`,
    `feedback/${WS}/12345-a.png`, // a timestamp is guessable, not a UUID
    `feedback/${WS}/${UUID}-a.png/`, `/feedback/${WS}/${UUID}-a.png`,
    `feedback/${WS}/../${WS}/${UUID}-a.png`, `feedback/./${UUID}-a.png`,
    `feedback/${WS}/${UUID}-a\\b.png`, `feedback/${WS}/${UUID}-a%2fb.png`, `feedback/${WS}/${UUID}-a.png?x=1`, `feedback/${WS}/${UUID}-a.png#f`,
    `feedback/${WS}/${UUID}-a\u0000.png`, `feedback/${WS}/${UUID}-a\n.png`,
    `feedback/${WS}/sub/${UUID}-a.png`,
    `embed-feedback/ws1/src1/capture-${UUID}.svg`, `embed-feedback/ws1/capture-${UUID}.png`,
    `branding/${WS}/${UUID}-logo.png`, `artifacts/${WS}/a.html`, `research/${WS}/a.pdf`,
    `feedback/${"a".repeat(65)}/${UUID}-a.png`, `feedback/${WS}/${UUID}-${"a".repeat(256)}`,
  ])("rejects %j", (key) => expect(isPublicFileKey(key)).toBe(false))

  it("rejects non-strings", () => {
    for (const value of [null, undefined, 1, {}, [`feedback/${WS}/${UUID}-a.png`]]) expect(isPublicFileKey(value)).toBe(false)
  })
})

describe("public file URLs", () => {
  const key = `feedback/${WS}/${UUID}-a.png`

  it("round-trips the exact relative route form", () => {
    expect(publicFileUrl(key)).toBe(`/api/files/public/${key}`)
    expect(parsePublicFileUrl(`/api/files/public/${key}`)).toBe(key)
  })

  it("refuses to build a URL for a key that is not valid", () => {
    expect(() => publicFileUrl("artifacts/a.html")).toThrow("Not a public file key")
  })

  it.each([
    `https://example.com/api/files/public/${key}`, `//example.com/api/files/public/${key}`, `api/files/public/${key}`,
    `/api/files/public/${key}?download=1`, `/api/files/public/${key}#x`, `/api/files/public/${key.replace("/", "%2F")}`,
    `/api/files/private/${key}`, `/api/files/public/artifacts/${WS}/a.html`, `/api/files/public/../${key}`,
    `https://abc123.public.blob.vercel-storage.com/${key}`, null, undefined, 5,
  ])("parse refuses %j", (value) => expect(parsePublicFileUrl(value)).toBeNull())
})
