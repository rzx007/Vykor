import { isDeepStrictEqual } from "node:util";
import { fault } from "@vykor/plugins";
import type { Approval, Installed } from "./grants.js";

export const messageActions = "vykor.message.actions@1";
export interface MessageAction {
  pluginId: string;
  packageDigest: string;
  id: string;
  title: string;
  targetId: string;
  needs: string;
}
const copy: MessageAction = { pluginId: "vykor", packageDigest: "", targetId: "message", id: "copy", title: "复制回复", needs: "" };
export const actionKey = (item: MessageAction) => [item.pluginId, item.targetId, item.id].join("/");

/** Only the point owner gets this handle. Contributions take their source from the verified installation. */
export function extensionPoints<T>(owner: {
  point: string;
  builtins: T[];
  collect(entry: Installed): T[];
  key(value: T): string;
  order?: readonly string[];
}) {
  const watchers = new Set<(snapshot: T[]) => void>();
  let current = owner.builtins;
  const list = (point: string) => {
    if (point !== owner.point) throw fault("forbidden");
    return structuredClone(current);
  };
  return {
    list,
    watch(point: string, fn: (snapshot: T[]) => void) {
      fn(list(point));
      watchers.add(fn);
      return () => { watchers.delete(fn); };
    },
    refresh(entries: Iterable<Installed>) {
      const rank = new Map(owner.order?.map((key, index) => [key, index]));
      const group = (item: T) => rank.get(owner.key(item)) ?? rank.size + Number(!owner.builtins.includes(item));
      const next = [...owner.builtins, ...Array.from(entries, owner.collect).flat()]
        .sort((a, b) => group(a) - group(b) || (owner.key(a) < owner.key(b) ? -1 : 1));
      if (isDeepStrictEqual(current, next)) return;
      current = next;
      for (const fn of watchers) fn(list(owner.point));
    },
  };
}

export function createMessageActions(allowed: (action: MessageAction) => boolean, order?: readonly string[]) {
  return extensionPoints({
    point: messageActions, builtins: [copy], key: actionKey, order,
    collect({ pkg }) {
      return (pkg.manifest.contributes?.[messageActions] ?? [])
        .filter(item => "targetId" in item)
        .map(item => ({ ...item, pluginId: pkg.manifest.id, packageDigest: pkg.digest }))
        .filter(allowed);
    },
  });
}

interface Contribution {
  pluginId: string;
  id: string;
  service: string;
  data: Record<string, string | boolean>;
  dependency?: string;
  conflict?: boolean;
}

/** A visible descriptor only gets a callable dependency name through an active grant. */
export function collectExtensions(owner: Installed, entries: Map<string, Installed>, grants: Approval[]) {
  const snapshots: Record<string, Contribution[]> = {};
  for (const [point, spec] of Object.entries(owner.pkg.manifest.extensionPoints ?? {})) {
    const expected = owner.pkg.points![point]!;
    const counts = new Map<string, number>();
    const collection = extensionPoints<Contribution>({
      point, builtins: [], key: item => item.pluginId + "/" + item.id,
      collect({ pkg }) {
        const items: Contribution[] = [];
        const pluginId = pkg.manifest.id;
        for (const item of pkg.manifest.contributes?.[point] ?? []) {
          if (!("owner" in item) || item.owner !== owner.pkg.manifest.id) continue;
          const offer = pkg.service?.provides[item.service];
          if (!offer || offer.contract !== expected.contract || offer.fingerprint !== expected.fingerprint ||
              Object.keys(item.data).length !== Object.keys(spec.fields).length ||
              Object.entries(spec.fields).some(([key, type]) => typeof item.data[key] !== type)) continue;
          const key = item.data[spec.uniqueBy] as string;
          counts.set(key, (counts.get(key) ?? 0) + 1);
          const dependency = grants.find(g => !g.view && g.from === item.owner && g.to === pluginId && g.service === item.service)?.alias;
          items.push({ pluginId, id: item.id, service: item.service, data: item.data, ...(dependency ? { dependency } : {}) });
        }
        return items;
      },
    });
    collection.refresh(entries.values());
    snapshots[point] = collection.list(point).map(item => ({
      ...item, conflict: counts.get(item.data[spec.uniqueBy] as string)! > 1,
    }));
  }
  return snapshots;
}
