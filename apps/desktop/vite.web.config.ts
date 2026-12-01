import { resolve } from "node:path"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vite"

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
    },
  }],
  worker: { format: "es" },
  build: { outDir: resolve("out/web"), emptyOutDir: true },
  preview: {
    host: "127.0.0.1", port: 4311, strictPort: true,
    headers: {
      "Content-Security-Policy": `connect-src ${daemonOrigins.join(" ")}; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
      "Referrer-Policy": "no-referrer",
    },
  },
})
