import { describe, expect, it } from "vitest"
import { appHostname, isLocalPreviewDomain, isValidPreviewDomain, previewDomainHostname, previewDomainSharesSiteWithApp, previewScheme } from "@/lib/preview-domain"

describe("scheme", () => {
  it("is http only for localhost domains, https for everything else (cannot be downgraded by configuration)", () => {
    expect(previewScheme("preview.localhost:3012")).toBe("http")
    expect(previewScheme("localhost")).toBe("http")
    expect(previewScheme("preview.example.net")).toBe("https")
    expect(previewScheme("localhost.example.net")).toBe("https")
    expect(previewScheme("evil-localhost")).toBe("https")
    expect(isLocalPreviewDomain("a.b.localhost")).toBe(true)
  })
  it("strips a port for host matching", () => {
    expect(previewDomainHostname(" Preview.Localhost:3012 ")).toBe("preview.localhost")
  })
})

describe("isValidPreviewDomain", () => {
  it.each(["preview.example.net", "a.b.example.co.uk", "x.localhost:3012", "localhost"])("accepts %s", (d) => expect(isValidPreviewDomain(d)).toBe(true))
  it.each(["", "example", "https://preview.example.net", "preview.example.net/path", "*.example.net", "preview.example.net:8443", "a b.example.net", "-a.example.net", "preview.example.net."])(
    "rejects %j",
    (d) => expect(isValidPreviewDomain(d)).toBe(false),
  )
})

describe("previewDomainSharesSiteWithApp", () => {
  it("treats the same last two labels as one site (fail closed)", () => {
    expect(previewDomainSharesSiteWithApp("preview.example.com", "compass.example.com")).toBe(true)
    expect(previewDomainSharesSiteWithApp("example.com", "compass.example.com")).toBe(true)
    expect(previewDomainSharesSiteWithApp("a.vercel.app", "b.vercel.app")).toBe(true)
  })
  it("accepts a different registrable domain", () => {
    expect(previewDomainSharesSiteWithApp("preview.example.net", "compass.example.com")).toBe(false)
  })
  it("does not pass when the app host is unknown", () => {
    expect(previewDomainSharesSiteWithApp("preview.example.net", null)).toBe(true)
  })
  it("allows a localhost preview domain next to a loopback or unknown app (a developer's machine) but not next to a real host", () => {
    expect(previewDomainSharesSiteWithApp("x.localhost:3012", "localhost")).toBe(false)
    expect(previewDomainSharesSiteWithApp("x.localhost:3012", null)).toBe(false)
    expect(previewDomainSharesSiteWithApp("x.localhost:3012", "compass.example.com")).toBe(true)
  })
  it("reads the host out of an app URL", () => {
    expect(appHostname("https://Compass.Example.com:8443/x")).toBe("compass.example.com")
    expect(appHostname("not a url")).toBeNull()
    expect(appHostname(undefined)).toBeNull()
  })
})
