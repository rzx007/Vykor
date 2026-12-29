function newThread(number) {
  const id = globalThis.crypto?.randomUUID?.() ?? `thread-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return { id, title: `聊天 ${number}`, messages: [] };
}

function copyThread(thread) {
  return { id: thread.id, title: thread.title, messages: thread.messages.map(message => ({ ...message })) };
}

/** Keep in-page chats local and discard any service result made stale by user action. */
export function createConversationController(deps, onChange = () => {}) {
  const threads = [newThread(1)];
  let activeId = threads[0].id;
  let operation;
  let clearing = false;

  function activeThread() {
    return threads.find(thread => thread.id === activeId);
  }

  function snapshot() {
    return { activeId, threads: threads.map(copyThread), busy: clearing || !!operation, canCancel: !!operation };
  }

  function publish() {
    onChange(snapshot());
  }

  function cancel() {
    operation?.abort();
    operation = undefined;
    publish();
  }

  function begin() {
    operation?.abort();
    operation = new AbortController();
    return operation;
  }

  function finish(current) {
    if (operation !== current) return;
    operation = undefined;
    publish();
  }

  function addThread() {
    cancel();
    const thread = newThread(threads.length + 1);
    threads.push(thread);
    activeId = thread.id;
    publish();
    return thread.id;
  }

  function switchThread(id) {
    if (!threads.some(thread => thread.id === id) || activeId === id) return;
    cancel();
    activeId = id;
    publish();
  }

  async function ask(input, context = "") {
    const thread = activeThread();
    const text = input.trim();
    if (clearing) return { status: "busy" };
    if (!text) return { status: "empty" };
    if (typeof deps?.assistant?.ask !== "function") return { status: "unavailable" };

    const current = begin();
    publish();
    try {
      const reply = await deps.assistant.ask(
        { thread: thread.id, context, input: text },
        { signal: current.signal },
      );
      if (operation !== current) return { status: "cancelled" };
      if (typeof reply !== "string") return { status: "failed", error: new Error("助手返回了无效结果") };
      if (!thread.messages.length) thread.title = [...text].slice(0, 24).join("");
      thread.messages.push({ role: "user", content: text }, { role: "assistant", content: reply });
      return { status: "done" };
    } catch (error) {
      return operation === current ? { status: "failed", error } : { status: "cancelled" };
    } finally {
      finish(current);
    }
  }

  async function polish(input) {
    if (clearing) return { status: "busy" };
    if (typeof deps?.model?.generate !== "function") return { status: "unavailable" };
    const current = begin();
    publish();
    try {
      const text = await deps.model.generate(
        { instruction: "润色用户提供的草稿，保留原意、事实和语气，只返回可供用户检查的草稿。", input },
        { signal: current.signal },
      );
      return operation === current && typeof text === "string"
        ? { status: "done", text }
        : { status: operation === current ? "failed" : "cancelled" };
    } catch (error) {
      return operation === current ? { status: "failed", error } : { status: "cancelled" };
    } finally {
      finish(current);
    }
  }

  async function clearAssistant() {
    if (clearing) return { status: "busy" };
    if (typeof deps?.assistant?.reset !== "function") return { status: "unavailable" };
    const thread = activeThread();
    // Once requested, finish the reset on this thread even if the user switches chats.
    clearing = true;
    cancel();
    try {
      if (!await deps.assistant.reset({ thread: thread.id })) throw new Error("助手没有确认清空，请重试。");
      thread.messages = [];
      thread.title = `聊天 ${threads.indexOf(thread) + 1}`;
      return { status: "done" };
    } catch (error) {
      return { status: "failed", error };
    } finally {
      clearing = false;
      publish();
    }
  }

  publish();
  return { addThread, ask, cancel, clearAssistant, getSnapshot: snapshot, polish, switchThread };
}
