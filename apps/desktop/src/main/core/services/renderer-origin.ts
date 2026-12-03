import { net, protocol, type Session } from "electron"
import { dirname, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { DESKTOP_SESSION_ORIGIN } from "@vykor/protocol"
import type { RuntimePaths } from "../app-context"

const scheme = new URL(DESKTOP_SESSION_ORIGIN).protocol.slice(0, -1)
const packagedDocument = DESKTOP_SESSION_ORIGIN + "/index.html"

export function rendererDocument(paths: RuntimePaths): URL {
  return new URL(paths.rendererUrl ?? packagedDocument)
}

export function trustedRendererOrigin(paths: RuntimePaths, address: string): string | undefined {
  try {
    const actual = new URL(address)
    const expected = rendererDocument(paths)
    actual.hash = ""
    expected.hash = ""
    if (actual.href === expected.href)
      return paths.rendererUrl ? expected.origin : DESKTOP_SESSION_ORIGIN
  } catch {
    // An empty, destroyed or opaque document cannot invoke privileged IPC.
  }
  return undefined
}

export function registerRendererScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
  ])
}

export function installRendererProtocol(browserSession: Session, indexHtml: string): void {
  const root = dirname(indexHtml)
  browserSession.protocol.handle(scheme, async (request) => {
    try {
      const url = new URL(request.url)
      const path = decodeURIComponent(url.pathname)
      if (request.method !== "GET" || url.host !== "app" || path.includes("\\"))
        return new Response(null, { status: 403 })
      const file = resolve(root, "." + path)
      if (!file.startsWith(root + sep)) return new Response(null, { status: 403 })
      const response = await net.fetch(pathToFileURL(file).href)
      if (url.pathname !== "/index.html") return response
      const headers = new Headers(response.headers)
      headers.set(
        "Content-Security-Policy",
        "frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
      )
      headers.set("X-Content-Type-Options", "nosniff")
      return new Response(response.body, { status: response.status, headers })
    } catch {
      return new Response(null, { status: 404 })
    }
  })
}
