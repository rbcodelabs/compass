import http from "node:http"
import type { AddressInfo } from "node:net"
import { test, expect } from "../fixtures/index"

/**
 * proxy.ts refuses browser writes marked `Sec-Fetch-Site: same-site` (PR #681).
 *
 * Real-browser, real-cookie smoke. `localhost:<other port>` is same-site but cross-origin to the app, which is exactly what a sibling
 * host on the same registrable domain looks like. `127.0.0.1` is a different site (cross-site). The signed-in session cookie is host-scoped
 * (not port-scoped) so the same-site page can attach it with `credentials: "include"`.
 */
const WRITE = "/api/notifications/read" // idempotent: marks only the caller's own notifications read

test("same-origin writes still work; a same-site cross-origin write is refused; reads and cross-site are not the guard's 403", async ({ page, orgSlug, workspaceSlug }, testInfo) => {
  const baseURL = testInfo.project.use.baseURL as string
  const app = new URL(baseURL)
  const body = JSON.stringify({ orgSlug, workspaceSlug, all: true })

  // A sibling "host": any page on another port of the same hostname.
  const sibling = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html")
    res.end("<!doctype html><title>sibling</title>")
  })
  await new Promise<void>((resolve) => sibling.listen(0, app.hostname === "localhost" ? "127.0.0.1" : app.hostname, resolve))
  const port = (sibling.address() as AddressInfo).port

  try {
    // 1. Normal same-origin write from the app's own page, with the session cookie.
    await page.goto(`${baseURL}/${orgSlug}/${workspaceSlug}/okrs`)
    const sameOrigin = await page.evaluate(
      async ([url, payload]) => {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: payload })
        return { status: r.status, text: await r.text() }
      },
      [WRITE, body],
    )
    expect(sameOrigin.status, sameOrigin.text).toBe(200)

    // 2. Same-site, cross-origin write carrying the session cookie: refused by the guard.
    const siblingUrl = `${app.protocol}//${app.hostname}:${port}/`
    await page.goto(siblingUrl)
    const sameSite = await page.evaluate(
      async ([url, payload]) => {
        const r = await fetch(url, { method: "POST", credentials: "include", mode: "no-cors", headers: { "content-type": "text/plain" }, body: payload })
        return { type: r.type }
      },
      [`${baseURL}${WRITE}`, body],
    )
    expect(sameSite.type).toBe("opaque") // no-cors: the browser sends it, the page cannot read it, so assert on the server side below

    // Server-side proof of what the guard did: replay the exact browser-observed header through the same cookie jar.
    const viaServer = await page.context().request.post(`${baseURL}${WRITE}`, {
      headers: { "content-type": "application/json", "sec-fetch-site": "same-site" },
      data: body,
      failOnStatusCode: false,
    })
    expect(viaServer.status()).toBe(403)
    expect(await viaServer.text()).toBe("Forbidden")
    expect(viaServer.headers()["cache-control"]).toBe("private, no-store")

    // 3. A real same-site browser POST, observed through the app's response via a CORS-readable request is impossible (no CORS on this route),
    //    so read the status with a navigation-style form post from the sibling page.
    const formStatus = await Promise.all([
      page.waitForResponse((r) => r.url() === `${baseURL}${WRITE}` && r.request().method() === "POST"),
      page.evaluate(
        ([url, payload]) => {
          const form = document.createElement("form")
          form.method = "POST"
          form.action = url
          form.enctype = "text/plain"
          const input = document.createElement("input")
          input.name = payload
          input.value = ""
          form.append(input)
          document.body.append(form)
          form.submit()
        },
        [`${baseURL}${WRITE}`, body],
      ),
    ]).then(([r]) => r.status())
    expect(formStatus).toBe(403)

    // 4. Reads are untouched, even when same-site.
    const read = await page.context().request.get(`${baseURL}/api/notifications/unread?orgSlug=${orgSlug}&workspaceSlug=${workspaceSlug}`, {
      headers: { "sec-fetch-site": "same-site" },
      failOnStatusCode: false,
    })
    expect(read.status()).not.toBe(403)

    // 5. Cross-site (127.0.0.1 vs localhost) never gets the Lax cookie and is left to the route: not the guard's 403 body.
    const crossSite = await page.context().request.post(`${baseURL}${WRITE}`, {
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      data: body,
      failOnStatusCode: false,
    })
    expect(await crossSite.text()).not.toBe("Forbidden")

    // 6. /api/workspace-import/* is outside the proxy matcher and applies the same guard itself.
    const importUrl = `${baseURL}/api/workspace-import/${orgSlug}/prepare`
    const importSameSite = await page.context().request.post(importUrl, { headers: { "content-type": "application/json", "sec-fetch-site": "same-site" }, data: "{}", failOnStatusCode: false })
    expect(importSameSite.status()).toBe(403)
    expect(await importSameSite.text()).toBe("Forbidden")
    const importSameOrigin = await page.context().request.post(importUrl, { headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, data: "{}", failOnStatusCode: false })
    expect(importSameOrigin.status()).not.toBe(403)

    // 7. A cookieless same-site write (a widget on a sibling host calling a bearer route) is not the guard's 403.
    // The functional project applies the signed-in storageState to every request context, so pass an explicitly empty one.
    const cookieless = await (await import("@playwright/test")).request.newContext({ storageState: { cookies: [], origins: [] } })
    const embed = await cookieless.post(`${baseURL}/api/oauth/register`, { headers: { "content-type": "application/json", "sec-fetch-site": "same-site" }, data: "{}", failOnStatusCode: false })
    expect(await embed.text()).not.toBe("Forbidden")
    await cookieless.dispose()
  } finally {
    await new Promise<void>((resolve) => sibling.close(() => resolve()))
  }
})
