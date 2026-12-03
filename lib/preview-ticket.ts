/**
 * The preview ticket, carried in the HOSTNAME of the preview URL (`<ticket>.<preview-domain>`).
 *
 * A path or cookie ticket breaks the previewed app (its absolute URLs like /assets/app.js lose the prefix) and cookies do not survive a
 * cross-site iframe in current browsers. A hostname survives both, and gives every conversation its own browser origin, so one previewed app
 * cannot see another's cookies or storage.
 *
 * Layout (33 bytes, base32, lowercase, no padding = 53 characters, inside the 63-character DNS label limit):
 *   1 byte  version << 1 | developer-class flag
 *  16 bytes subject id (UUID): a conversation id (version 1)
 *   2 bytes port in the sandbox
 *   4 bytes expiry, unix seconds
 *  10 bytes HMAC-SHA256 over the first 23 bytes, byte 0 included (truncated; 80 bits is ample against online guessing)
 *
 * byte 0:  0b0000_010d = 2 / 3  version 1, conversation id, d = developer class. Other versions are reserved and rejected (fail closed).
 *
 * A ticket is a bearer URL: whoever holds it can use the preview until it expires. Compass mints it only after checking that the viewer may
 * see the conversation. THIS MODULE ONLY MINTS AND OPENS: nothing in this repository serves a ticket host yet. The service that does must
 * open the label with `openPreviewTicket`, derive the sandbox from the id and flag, and refuse anything else.
 */

import { createHmac, timingSafeEqual } from "node:crypto"
import { previewDomainHostname } from "@/lib/preview-domain"

const CONVERSATION_VERSION = 1
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
const MAC_BYTES = 10
const BODY_BYTES = 23
export const PREVIEW_TICKET_MAX_SECONDS = 24 * 60 * 60
export const PREVIEW_TICKET_LABEL_LENGTH = 53
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type PreviewTicket = { conversationId: string; developer: boolean; port: number; expiresAt: number }
export type OpenedPreviewTicket = { ok: true; ticket: PreviewTicket } | { ok: false; reason: "invalid" | "expired" }

function base32(bytes: Buffer): string {
  let bits = 0
  let value = 0
  let out = ""
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

function unbase32(text: string): Buffer | null {
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of text) {
    const index = ALPHABET.indexOf(ch)
    if (index < 0) return null
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

const mac = (secret: string, body: Buffer) => createHmac("sha256", `compass-preview-ticket-v1:${secret}`).update(body).digest().subarray(0, MAC_BYTES)

const uuidFromBytes = (bytes: Buffer) => {
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Returns the DNS label, or null when the inputs cannot be encoded (no secret, not a UUID, port outside 1024-65535, bad expiry). */
export function mintPreviewTicket(ticket: PreviewTicket, secret: string): string | null {
  if (!secret || typeof ticket.conversationId !== "string" || !UUID.test(ticket.conversationId)) return null
  if (!Number.isInteger(ticket.port) || ticket.port < 1024 || ticket.port > 65535) return null
  if (!Number.isInteger(ticket.expiresAt) || ticket.expiresAt <= 0 || ticket.expiresAt > 0xffffffff) return null
  const body = Buffer.alloc(BODY_BYTES)
  body[0] = (CONVERSATION_VERSION << 1) | (ticket.developer ? 1 : 0)
  Buffer.from(ticket.conversationId.replace(/-/g, ""), "hex").copy(body, 1)
  body.writeUInt16BE(ticket.port, 17)
  body.writeUInt32BE(ticket.expiresAt, 19)
  return base32(Buffer.concat([body, mac(secret, body)]))
}

export function openPreviewTicket(label: string, secret: string, nowMs = Date.now()): OpenedPreviewTicket {
  if (!secret || label.length !== PREVIEW_TICKET_LABEL_LENGTH) return { ok: false, reason: "invalid" }
  const bytes = unbase32(label.toLowerCase())
  if (!bytes || bytes.length < BODY_BYTES + MAC_BYTES) return { ok: false, reason: "invalid" }
  const body = bytes.subarray(0, BODY_BYTES)
  const given = bytes.subarray(BODY_BYTES, BODY_BYTES + MAC_BYTES)
  const expected = mac(secret, body)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "invalid" }
  if (body[0]! >> 1 !== CONVERSATION_VERSION) return { ok: false, reason: "invalid" }
  const ticket: PreviewTicket = {
    conversationId: uuidFromBytes(body.subarray(1, 17)),
    developer: (body[0]! & 1) === 1,
    port: body.readUInt16BE(17),
    expiresAt: body.readUInt32BE(19),
  }
  if (ticket.expiresAt * 1000 <= nowMs) return { ok: false, reason: "expired" }
  return { ok: true, ticket }
}

/** `<ticket>.<domain>` for a freshly minted ticket. */
export function previewHostFor(ticket: PreviewTicket, secret: string, domain: string): string | null {
  const label = mintPreviewTicket(ticket, secret)
  return label ? `${label}.${domain}` : null
}

/**
 * The ticket label of a Host header on the preview domain, or null when the host is anything else. Only host names are compared:
 * a port on either side (`PREVIEW_DOMAIN=preview.localhost:3012`, `Host: <ticket>.preview.localhost:3012`) is ignored.
 */
export function ticketLabelFromHost(hostHeader: string | undefined, domain: string): string | null {
  if (!hostHeader) return null
  const host = hostHeader.toLowerCase().replace(/:\d+$/, "")
  const suffix = `.${previewDomainHostname(domain)}`
  if (!host.endsWith(suffix)) return null
  const label = host.slice(0, -suffix.length)
  return label.length === PREVIEW_TICKET_LABEL_LENGTH && !label.includes(".") ? label : null
}
