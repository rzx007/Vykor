import { createRequire } from "node:module"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const desktop = createRequire(new URL("../../apps/desktop/package.json", import.meta.url))
const { build } = desktop("esbuild")
const JSZip = desktop("jszip")
const sdk = fileURLToPath(new URL("../../packages/plugins/src/desktop-sdk.ts", import.meta.url))

// Both examples ship a single offline HTML file and use the desktop's installed build tools.
export async function buildDesktopPage(entryUrl, name, writeOutput = false) {
  const directory = dirname(fileURLToPath(entryUrl))
  const script = await build({
    entryPoints: [join(directory, name + ".ts")], bundle: true, platform: "browser",
    alias: { "@vykor/plugins/desktop-sdk": sdk },
    write: false, format: "iife", target: "es2022", charset: "utf8", minify: true,
  })
  const template = await readFile(join(directory, name + ".template.html"), "utf8")
  const html = template.replace("<!-- OFFLINE_SCRIPT -->",
    () => "<script>" + script.outputFiles[0].text.replace(/<\/script/gi, "<\\/script") + "</script>")
  const zip = new JSZip()
  for (const path of [".vykor-plugin/plugin.json", "ui/desktop.json", "LICENSE"]) zip.file(path, await readFile(join(directory, path)))
  const manifest = JSON.parse(await zip.file("ui/desktop.json").async("string"))
  for (const { component } of Object.values(manifest.slots).flat()) {
    if (component) zip.file(component.slice(2), await readFile(join(directory, component)))
  }
  const htmlPath = "ui/" + name + ".html"
  zip.file(htmlPath, html)
  const archive = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
  if (writeOutput) {
    const output = resolve(process.argv[2] ?? join(directory, "../../../apps/desktop/out/examples", basename(directory) + ".zip"))
    await writeFile(join(directory, htmlPath), html)
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, archive)
    console.log(output)
  }
  return { html, archive }
}
