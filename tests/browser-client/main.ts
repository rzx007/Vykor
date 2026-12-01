import { VykorApiError, VykorClient, type SessionDirectoryResult, type SessionFileInfo, type SessionTextFileResult, type SessionFindFilesResult, type SessionSearchFilesResult } from "@rzx/client";

// A real browser consumer keeps the complete resource reachable without issuing requests.
const client = new VykorClient({ baseUrl: "http://127.0.0.1:8787" });
async function readSessionWorkspace(sessionId: string, signal?: AbortSignal) {
  const directory: SessionDirectoryResult = await client.files.list(sessionId, { signal });
  const file: SessionFileInfo = await client.files.stat(sessionId, "README.md", { signal });
  const text: SessionTextFileResult = await client.files.readText(sessionId, "README.md", { maxBytes: 4096, signal });
  const found: SessionFindFilesResult = await client.files.find(sessionId, { pattern: "**/*.ts", signal });
  const searched: SessionSearchFilesResult = await client.files.search(sessionId, { query: "literal [text]", caseSensitive: false, signal });
  return { directory, file, text, found, searched };
}
Object.assign(window, { vykorClient: client, readSessionWorkspace });

async function openDesktopExtensionCheck(baseUrl: string, token: string) {
  const { desktopExtensions } = new VykorClient({ baseUrl, token });
  const signal = AbortSignal.timeout(20_000);
  const catalog = await desktopExtensions.catalog({ signal });
  const entry = catalog.contributions.find(item => item.pluginId === "fixture.browser-extensions");
  if (!entry?.html) throw new Error("Approved extension is missing");
  const resource = {
    pluginId: entry.pluginId, scope: entry.scope, expectedPackageDigest: entry.packageDigest,
    resourceId: entry.html.resourceId, revision: catalog.revision,
  };
  const { bytes } = await desktopExtensions.readResource(resource, { signal });
  const notices = desktopExtensions.subscribe({ signal })[Symbol.asyncIterator]();
  const baseline = await notices.next();
  if (baseline.done || baseline.value.revision !== catalog.revision) throw new Error("Wrong starting revision");
  return {
    text: new TextDecoder().decode(bytes),
    async afterChange() {
      try {
        const changed = await notices.next();
        if (changed.done || changed.value.revision <= catalog.revision) throw new Error("No directory change received");
        const current = await desktopExtensions.catalog({ signal });
        if (current.contributions.some(item => item.pluginId === entry.pluginId)) throw new Error("Disabled extension still listed");
        try {
          await desktopExtensions.readResource(resource, { signal });
        } catch (error) {
          if (error instanceof VykorApiError && error.status === 409) return changed.value.revision;
          throw error;
        }
        throw new Error("Old resource reference was accepted");
      } finally {
        await notices.return?.();
      }
    },
  };
}
Object.assign(window, { openDesktopExtensionCheck });
