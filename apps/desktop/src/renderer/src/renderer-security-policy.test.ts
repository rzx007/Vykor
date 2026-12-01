import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"

import { JSDOM } from "jsdom"
import { describe, expect, it } from "vitest"

describe("renderer content security policy", () => {
  it("pins the React import map to approved component modules", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
    const document = new JSDOM(html).window.document
    const map = document.querySelector('script[type="importmap"]')!.textContent!
    const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute("content")!
    const scripts = policy.split(";").find(part => part.trim().startsWith("script-src "))!
    expect(scripts.trim().split(/\s+/)).toEqual([
      "script-src", "'self'", "vykor-desktop-component:", "'sha256-" + createHash("sha256").update(map).digest("base64") + "'",
    ])
    expect(Object.keys(JSON.parse(map).scopes)).toEqual(["vykor-desktop-component://module/"])
  })
  it("allows isolated MCP Apps and document previews without opening remote or retired frames", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
    const document = new JSDOM(html).window.document
    const policy = document
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute("content")
    const frameSources = policy
      ?.split(";")
      .map((directive) => directive.trim().split(/\s+/))
      .find(([name]) => name === "frame-src")
      ?.slice(1)

    expect(frameSources).toEqual(["'self'", "vykor-plugin-app:", "vykor-preview:", "vykor-desktop-extension:"])
  })

  it("allows local blob image previews without allowing remote images", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
    const document = new JSDOM(html).window.document
    const policy = document
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute("content")
    const imageSources = policy
      ?.split(";")
      .map((directive) => directive.trim().split(/\s+/))
      .find(([name]) => name === "img-src")
      ?.slice(1)

    expect(imageSources).toContain("blob:")
    expect(imageSources).not.toContain("http:")
    expect(imageSources).not.toContain("https:")
  })
})
