import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import { mintPreviewTicket, openPreviewTicket, previewHostFor, ticketLabelFromHost, PREVIEW_TICKET_LABEL_LENGTH } from "@/lib/preview-ticket"

const SECRET = "s".repeat(40)
const ID = "5d2a7e14-3b9c-4f60-8a21-c7e9d0f4b312"
const NOW = 1_800_000_000_000
const ticket = (over: Partial<Parameters<typeof mintPreviewTicket>[0]> = {}) => ({ conversationId: ID, developer: true, port: 3000, expiresAt: NOW / 1000 + 600, ...over })

describe("preview ticket", () => {
  it("round-trips the conversation, class, port and expiry in a 53-character DNS label", () => {
    const label = mintPreviewTicket(ticket(), SECRET)!
    expect(label).toHaveLength(PREVIEW_TICKET_LABEL_LENGTH)
    expect(label).toMatch(/^[a-z2-7]+$/)
    expect(openPreviewTicket(label, SECRET, NOW)).toEqual({ ok: true, ticket: ticket() })
    expect(openPreviewTicket(mintPreviewTicket(ticket({ developer: false }), SECRET)!, SECRET, NOW)).toMatchObject({ ok: true, ticket: { developer: false } })
  })

  it("rejects a label signed with another secret", () => {
    expect(openPreviewTicket(mintPreviewTicket(ticket(), SECRET)!, "o".repeat(40), NOW)).toEqual({ ok: false, reason: "invalid" })
  })

  it("rejects a tampered label (any one character changed)", () => {
    const label = mintPreviewTicket(ticket(), SECRET)!
    for (const i of [0, 5, 20, 30, 40, 52]) {
      const swapped = label[i] === "a" ? "b" : "a"
      expect(openPreviewTicket(label.slice(0, i) + swapped + label.slice(i + 1), SECRET, NOW).ok).toBe(false)
    }
  })

  it("expires: valid before the expiry, expired at and after it", () => {
    const label = mintPreviewTicket(ticket({ expiresAt: NOW / 1000 + 10 }), SECRET)!
    expect(openPreviewTicket(label, SECRET, NOW).ok).toBe(true)
    expect(openPreviewTicket(label, SECRET, NOW + 10_000)).toEqual({ ok: false, reason: "expired" })
    expect(openPreviewTicket(label, SECRET, NOW + 60_000)).toEqual({ ok: false, reason: "expired" })
  })

  it("rejects labels of the wrong length or alphabet, and an empty secret", () => {
    const label = mintPreviewTicket(ticket(), SECRET)!
    expect(openPreviewTicket(label.slice(1), SECRET, NOW).ok).toBe(false)
    expect(openPreviewTicket(`${label}a`, SECRET, NOW).ok).toBe(false)
    expect(openPreviewTicket("1".repeat(PREVIEW_TICKET_LABEL_LENGTH), SECRET, NOW).ok).toBe(false)
    expect(openPreviewTicket(label, "", NOW).ok).toBe(false)
  })

  it("refuses an unknown version even with a valid MAC (fails closed)", () => {
    // Re-sign a body whose version byte is 2: only a signer who knows the secret could, which is exactly the case a future version covers.
    const label = mintPreviewTicket(ticket(), SECRET)!
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567"
    let bits = 0, value = 0
    const bytes: number[] = []
    for (const ch of label) { value = (value << 5) | alphabet.indexOf(ch); bits += 5; if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8 } }
    const body = Buffer.from(bytes.slice(0, 23))
    body[0] = (2 << 1) | 1
    const mac = createHmac("sha256", `compass-preview-ticket-v1:${SECRET}`).update(body).digest().subarray(0, 10)
    const all = Buffer.concat([body, mac])
    let out = ""; bits = 0; value = 0
    for (const b of all) { value = (value << 8) | b; bits += 8; while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5 } }
    if (bits > 0) out += alphabet[(value << (5 - bits)) & 31]
    expect(out).toHaveLength(PREVIEW_TICKET_LABEL_LENGTH)
    expect(openPreviewTicket(out, SECRET, NOW)).toEqual({ ok: false, reason: "invalid" })
  })

  it("will not mint for a bad id, port, expiry or secret", () => {
    expect(mintPreviewTicket(ticket({ conversationId: "not-a-uuid" }), SECRET)).toBeNull()
    expect(mintPreviewTicket(ticket({ port: 1023 }), SECRET)).toBeNull()
    expect(mintPreviewTicket(ticket({ port: 65536 }), SECRET)).toBeNull()
    expect(mintPreviewTicket(ticket({ port: 80.5 }), SECRET)).toBeNull()
    expect(mintPreviewTicket(ticket({ expiresAt: 0 }), SECRET)).toBeNull()
    expect(mintPreviewTicket(ticket({ expiresAt: 0x1_0000_0000 }), SECRET)).toBeNull()
    expect(mintPreviewTicket(ticket(), "")).toBeNull()
  })

  it("gives different conversations, ports and classes different labels", () => {
    const labels = new Set([
      mintPreviewTicket(ticket(), SECRET),
      mintPreviewTicket(ticket({ port: 3001 }), SECRET),
      mintPreviewTicket(ticket({ developer: false }), SECRET),
      mintPreviewTicket(ticket({ conversationId: "5d2a7e14-3b9c-4f60-8a21-c7e9d0f4b313" }), SECRET),
    ])
    expect(labels.size).toBe(4)
  })
})

describe("host helpers", () => {
  const label = mintPreviewTicket(ticket(), SECRET)!
  it("previewHostFor joins label and domain", () => {
    expect(previewHostFor(ticket(), SECRET, "preview.example.net")).toBe(`${label}.preview.example.net`)
  })
  it("ticketLabelFromHost returns the label only for a direct child of the domain, ignoring ports and case", () => {
    expect(ticketLabelFromHost(`${label}.preview.example.net`, "preview.example.net")).toBe(label)
    expect(ticketLabelFromHost(`${label.toUpperCase()}.PREVIEW.example.net:443`, "preview.example.net")).toBe(label)
    expect(ticketLabelFromHost(`${label}.preview.localhost:3012`, "preview.localhost:3012")).toBe(label)
    expect(ticketLabelFromHost(`x.${label}.preview.example.net`, "preview.example.net")).toBeNull()
    expect(ticketLabelFromHost(`${label}.other.example.net`, "preview.example.net")).toBeNull()
    expect(ticketLabelFromHost(`short.preview.example.net`, "preview.example.net")).toBeNull()
    expect(ticketLabelFromHost(undefined, "preview.example.net")).toBeNull()
  })
})
