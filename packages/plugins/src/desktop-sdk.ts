/// <reference lib="dom" />

/** Bundle this browser-only entry point into a desktop contribution's HTML. */
export type DesktopJson =
  | null
  | boolean
  | number
  | string
  | DesktopJson[]
  | { [key: string]: DesktopJson };
export type DesktopWindowContext = {
  theme: "light" | "dark";
  reducedMotion: boolean;
  page: string;
  session?: { active: true } | null;
};
export type DesktopSurface = {
  width: number;
  height: number;
  pixelRatio: number;
  visible: boolean;
  seed: string;
};
export interface DesktopSessionSummary {
  title: string;
  status: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  cursor: number;
}
export interface DesktopSessionMessage {
  id: string;
  seq: number;
  role: "user" | "assistant";
  text: string;
  tools: { partId: string; name: string; status: string }[];
  truncated: boolean;
}
export interface DesktopSessionMessages {
  messages: DesktopSessionMessage[];
  nextCursor: string | null;
}
export interface DesktopSessionTool {
  messageId: string;
  partId: string;
  name: string;
  status: string;
  input?: DesktopJson;
  output?: DesktopJson;
  truncated: boolean;
}
export interface DesktopSessionChange {
  cursor: number | null;
}
export type DesktopSettingValue = string | boolean | number;

type Listener<T> = (value: T) => void;
type Topic = "context" | "surface" | "session";

function connectPort(): Promise<MessagePort> {
  if (window === window.parent)
    return Promise.reject(
      new Error("Desktop contribution requires a host frame"),
    );
  return new Promise((resolve, reject) => {
    const receive = (event: MessageEvent) => {
      if (
        event.source !== window.parent ||
        event.data?.type !== "vykor.desktop.connect" ||
        event.data?.version !== 1 ||
        event.ports.length !== 1
      )
        return;
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      resolve(event.ports[0]!);
    };
    const timer = setTimeout(() => {
      window.removeEventListener("message", receive);
      window.parent.postMessage({ type: "vykor.desktop.error", version: 1 }, "*");
      reject(new Error("Desktop host did not connect"));
    }, 15000);
    window.addEventListener("message", receive);
    window.parent.postMessage({ type: "vykor.desktop.ready", version: 1 }, "*");
  });
}

/** Call once per document. A subscription delivers its initial value and later changes. */
export async function connectDesktopHost() {
  const port = await connectPort();
  let nextId = 0;
  let closed = false;
  const pending = new Map<
    string,
    { finish: (value: unknown, error?: string) => void }
  >();
  const listeners = {
    context: new Set<Listener<DesktopWindowContext>>(),
    surface: new Set<Listener<DesktopSurface>>(),
    session: new Set<Listener<DesktopSessionChange>>(),
  };

  function request<T>(
    method: string,
    params: Record<string, DesktopJson> = {},
  ): Promise<T> {
    if (closed)
      return Promise.reject(new Error("Desktop host connection closed"));
    const id = String(++nextId);
    return new Promise((resolve, reject) => {
      // A user may leave the draft confirmation open. Only an actual decision or
      // the document closing ends that request.
      const timer =
        method === "composer.insert"
          ? undefined
          : setTimeout(
              () => finish(null, "Desktop host request timed out"),
              30000,
            );
      const finish = (value: unknown, error?: string) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error !== undefined) reject(new Error(error));
        else resolve(value as T);
      };
      pending.set(id, { finish });
      try {
        port.postMessage({ version: 1, id, method, params });
      } catch (error) {
        finish(null, String(error));
      }
    });
  }

  port.onmessage = ({ data }) => {
    if (data?.version !== 1) return;
    if (data.event === "context")
      for (const listener of listeners.context) listener(data.value);
    else if (data.event === "surface")
      for (const listener of listeners.surface) listener(data.value);
    else if (data.event === "session")
      for (const listener of listeners.session) listener(data.value);
    else pending.get(data.id)?.finish(data.result, data.error);
  };

  function topic<T>(name: Topic, subscribers: Set<Listener<T>>) {
    return {
      read: () => request<T>(name + ".read"),
      subscribe: async (listener: Listener<T>): Promise<() => void> => {
        subscribers.add(listener);
        try {
          listener(await request<T>(name + ".subscribe"));
        } catch (error) {
          subscribers.delete(listener);
          throw error;
        }
        return () => {
          subscribers.delete(listener);
          if (!subscribers.size)
            void request(name + ".subscribe", { active: false }).catch(
              () => {},
            );
        };
      },
    };
  }

  function disconnect() {
    closed = true;
    port.close();
    listeners.context.clear();
    listeners.surface.clear();
    listeners.session.clear();
    for (const item of pending.values())
      item.finish(null, "Desktop host connection closed");
    window.removeEventListener("pagehide", disconnect);
  }
  window.addEventListener("pagehide", disconnect, { once: true });

  return {
    host: {
      describe: () => request<Record<string, DesktopJson>>("host.describe"),
    },
    context: topic("context", listeners.context),
    surface: topic("surface", listeners.surface),
    session: {
      readSummary: () =>
        request<DesktopSessionSummary | null>("session.readSummary"),
      readMessages: (options: { cursor?: string; limit?: number } = {}) =>
        request<DesktopSessionMessages>("session.readMessages", options),
      readTool: (tool: { messageId: string; partId: string }) =>
        request<DesktopSessionTool>("session.readTool", tool),
      subscribe: topic("session", listeners.session).subscribe,
    },
    navigation: {
      revealMessage: async (target: { messageId: string }) => {
        await request("navigation.revealMessage", target);
      },
    },
    composer: {
      insert: async (draft: { text: string }) => {
        await request("composer.insert", draft);
      },
    },
    settings: {
      read: () => request<Record<string, DesktopSettingValue>>("settings.read"),
      write: async (update: { id: string; value: DesktopSettingValue }) => {
        await request("settings.write", update);
      },
    },
    view: {
      open: async (id: string) => {
        await request("view.open", { id });
      },
      close: async () => {
        await request("view.close");
      },
    },
    state: {
      read: () => request<DesktopJson>("state.read"),
      write: async (value: DesktopJson) => {
        await request("state.write", { value });
      },
    },
    disconnect,
  };
}
