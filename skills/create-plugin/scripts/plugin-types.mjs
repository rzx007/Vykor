// Generate local editor declarations from a trusted author's package without executing the entry.
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"

const [, , source, output] = process.argv
const root = realpathSync(source)
function load(file) {
  const path = realpathSync(resolve(root, file))
  const name = relative(root, path)
  if (isAbsolute(name) || name.startsWith("..")) throw Error("Outside the plugin directory")
  return JSON.parse(readFileSync(path, "utf8"))
}
const manifest = load(".vykor-plugin/plugin.json")
if (manifest.schemaVersion !== 3) throw Error("Expected a v3 manifest")
const quote = JSON.stringify
const platformContracts = {
  "vykor.storage@1": { has: { input: { key: "string" }, output: "boolean" } },
  "vykor.model@1": { generate: { input: { instruction: "string", input: "string" }, output: "string" } },
  "vykor.assistant@1": {
    ask: { input: { thread: "string", context: "string", input: "string" }, output: "string" },
    reset: { input: { thread: "string" }, output: "boolean" },
  },
}
function object(fields, value) {
  return "{ " + Object.entries(fields ?? {}).map(([k, v]) => quote(k) + ": " + value(v)).join("; ") + " }"
}
function type(field, provider) {
  if (field === "visibleMessage") return provider ? "ResourceKey" : "VisibleMessageRef"
  if (field === "string" || field === "boolean") return field
  throw Error("Unknown field type")
}
function dependency(spec) {
  if (typeof spec !== "string") {
    if (spec?.contract?.startsWith("vykor.")) throw Error("Built-in platform dependencies must use the service shorthand")
    return spec
  }
  const optional = spec.endsWith("?")
  const contract = optional ? spec.slice(0, -1) : spec
  if (!Object.hasOwn(platformContracts, contract)) throw Error("Unknown platform contract")
  return { contract, methods: Object.keys(platformContracts[contract]), ...(optional ? { optional: true } : {}) }
}
function service(spec, provider) {
  const methods = platformContracts[spec.contract] ?? (spec.contract.startsWith("vykor.")
    ? (() => { throw Error("Unknown platform contract") })()
    : load(spec.schema).methods)
  const names = provider ? Object.keys(methods) : spec.methods
  return object(Object.fromEntries(names.map(name => [name, methods[name]])), ({ input, output }) => {
    const data = object(input, field => type(field, provider))
    const result = typeof output === "object" ? object(output, type) : type(output)
    const options = provider ? "options: { signal: AbortSignal }" : "options?: { signal?: AbortSignal }"
    return "(input: " + data + ", " + options + ") => " + (provider ? result + " | " : "") + "Promise<" + result + ">"
  })
}
function context(entry, page = false) {
  const deps = object(entry.inject, raw => {
    const spec = dependency(raw)
    return service(spec, false) + (spec.optional ? " | undefined" : "")
  })
  const offers = object(entry.provides, spec => service(spec, true))
  return "Context<" + deps + ", " + offers + ", " + (page ? "Promise<void>" : "void") + ">"
}
writeFileSync(output, `export type VisibleMessageRef = string & { readonly page: unique symbol }
export type ResourceKey = string & { readonly resource: unique symbol }
interface Context<Dependencies, Offers, Registration> {
  readonly deps: Readonly<Dependencies>
  readonly signal: AbortSignal
  onDispose(fn: () => void): void
  provide<K extends keyof Offers>(alias: K, implementation: Offers[K]): Registration
}
interface Page {
  activation: { subscribe(fn: (action: { actionId: string; message: VisibleMessageRef; signal: AbortSignal }) => void): () => void }
}
export type Backend = ${manifest.service ? context(manifest.service) : "never"}
export type Views = ${object(manifest.views, entry => context(entry, true) + " & Page")}
`)
