import { resolve } from "node:path"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vite"
import { buildDocumentPreview } from "./scripts/document-preview-build"

const webUrl = new URL(process.env.VYKOR_WEB_ORIGIN ?? "http://127.0.0.1:4311")
if (!["http:", "https:"].includes(webUrl.protocol) || webUrl.href !== webUrl.origin + "/")
  throw new Error("VYKOR_WEB_ORIGIN must be one exact HTTP(S) origin")
const webOrigin = webUrl.origin
const previewEntry = `${webOrigin}/document-preview/index.html`
const previewAssets = `${webOrigin}/document-preview/`
const documentPolicy = `default-src 'none'; script-src ${previewAssets}; style-src ${previewAssets} 'unsafe-inline'; img-src ${previewAssets} data: blob:; font-src ${previewAssets} data: blob:; connect-src ${previewAssets} blob:; worker-src ${previewAssets} blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`

const daemonOrigins = (process.env.VYKOR_WEB_DAEMONS ?? "http://127.0.0.1:4310").split(",").map(value => {
  const url = new URL(value.trim())
  if (!["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/")
    throw new Error("VYKOR_WEB_DAEMONS must contain exact HTTP(S) origins")
  return url.origin
})

export default defineConfig({
  root: resolve("src/renderer"),
  resolve: { alias: { "@renderer": resolve("src/renderer/src"), "@shared": resolve("src/shared") } },
  plugins: [react(), tailwindcss(), {
    name: "web-session-policy",
    transformIndexHtml(html) {
      // The preview server sets the exact deployment origins in its response header.
      return html.replace(/connect-src [^;]+;/, "connect-src http: https:;")
        .replace(/frame-src [^"]+/, `frame-src ${previewEntry}`)
    },
    async closeBundle() {
      await buildDocumentPreview(resolve("out/web/document-preview"))
    },
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => {
        const documentAsset = request.url?.split("?")[0]?.startsWith("/document-preview/")
        response.setHeader("Content-Security-Policy", documentAsset ? documentPolicy :
          `connect-src ${daemonOrigins.join(" ")}; frame-src ${previewEntry}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`)
        response.setHeader("X-Content-Type-Options", "nosniff")
        // The sandbox has an opaque origin; local static modules, PDF resources and fonts need CORS.
        if (documentAsset) response.setHeader("Access-Control-Allow-Origin", "*")
        next()
      })
    },
  }],
  worker: { format: "es" },
  build: { outDir: resolve("out/web"), emptyOutDir: true },
  preview: {
    host: "127.0.0.1", port: 4311, strictPort: true,
    headers: {
      "Referrer-Policy": "no-referrer",
    },
  },
})
