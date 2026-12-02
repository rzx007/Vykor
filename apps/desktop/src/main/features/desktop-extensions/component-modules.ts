import { createHash, randomUUID } from "node:crypto"
import type { IsolatedDocumentRequest } from "@main/core/services/document-security"

export const COMPONENT_SCHEME = "vykor-desktop-component"
const runtimePrefix = COMPONENT_SCHEME + "://runtime/"
const runtimeExports = new Map([
  [
    "react",
    "Activity,Children,Component,Fragment,Profiler,PureComponent,StrictMode,Suspense,act,cache,cacheSignal,captureOwnerStack,cloneElement,createContext,createElement,createRef,forwardRef,isValidElement,lazy,memo,startTransition,use,useActionState,useCallback,useContext,useDebugValue,useDeferredValue,useEffect,useEffectEvent,useId,useImperativeHandle,useInsertionEffect,useLayoutEffect,useMemo,useOptimistic,useReducer,useRef,useState,useSyncExternalStore,useTransition,version",
  ],
  ["jsx-runtime", "Fragment,jsx,jsxs"],
])

/** Each live mount owns its module URL, so another mount cannot revive a retired request. */
export class ComponentModuleStore {
  private readonly mounts = new Map<string, { owner: number; url: string; source: string }>()

  register(owner: number, identity: string, source: string) {
    const mountId = randomUUID()
    const digest = createHash("sha256").update(identity).update(mountId).digest("hex")
    const url = COMPONENT_SCHEME + "://module/" + digest + ".js"
    this.mounts.set(mountId, { owner, url, source })
    return { mountId, url }
  }
  revoke(mountId: string) {
    this.mounts.delete(mountId)
  }
  isPluginFrame() {
    return false
  }
  authorizeRequest(request: IsolatedDocumentRequest) {
    if (
      request.method !== "GET" ||
      request.resourceType !== "script" ||
      request.frameTreeNodeId === undefined ||
      request.frameTreeNodeId !== request.mainFrameTreeNodeId
    )
      return false
    const runtime =
      request.url.startsWith(runtimePrefix) &&
      runtimeExports.has(request.url.slice(runtimePrefix.length))
    return [...this.mounts.values()].some(
      (m) => m.owner === request.ownerId && (m.url === request.url || runtime)
    )
  }
  respond(request: Request): Response {
    const runtime = request.url.startsWith(runtimePrefix) && request.url.slice(runtimePrefix.length)
    const names = runtime && runtimeExports.get(runtime)
    const source = names
      ? `const api = globalThis[Symbol.for("vykor.component.${runtime}")]; export default api; export const {${names}} = api;`
      : [...this.mounts.values()].find((m) => m.url === request.url)?.source
    if (source === undefined || request.method !== "GET") return new Response(null, { status: 404 })
    return new Response(source, {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  }
}
