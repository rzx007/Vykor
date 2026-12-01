import { connectDesktopHost } from "@vykor/plugins/desktop-sdk";

async function openRecords() {
  const host = await connectDesktopHost();
  const { placement, capabilities } = await host.host.describe();
  const grants = new Set(Array.isArray(capabilities) ? capabilities : []);
  const can = (name: string) => grants.has("desktop:" + name);
  const element = <T extends HTMLElement = HTMLElement>(id: string) =>
    document.querySelector<T>("#" + id)!;
  const summary = element("summary"),
    status = element("status"),
    list = element("messages");
  const filter = element<HTMLInputElement>("filter"),
    more = element<HTMLButtonElement>("more");
  const settings = await host.settings.read();
  document.body.classList.toggle("compact", settings.density === "紧凑");

  if (placement === "settings.extension") {
    element("heading").textContent = "记录显示偏好";
    const density = element<HTMLSelectElement>("density");
    density.value = String(settings.density);
    element("preferences").hidden = false;
    element("save-density").onclick = async () => {
      try {
        await host.settings.write({ id: "density", value: density.value });
        status.textContent = "行间距已保存";
      } catch {
        status.textContent = "保存失败，请重新打开设置后再试。";
      }
    };
    return;
  }

  const floating = placement === "shell.floating";
  const showMessages = !floating && can("session.readContent");
  const pageSize = Math.max(
    1,
    Math.min(100, Math.floor(Number(settings.pageSize) || 50)),
  );
  element("heading").textContent = floating ? "当前会话摘要" : "会话记录";
  element("records").hidden = !showMessages;
  if (!floating && !showMessages) status.textContent = "未批准读取会话正文。";
  if (!can("session.readSummary")) summary.textContent = "未批准读取会话摘要。";

  type Message = Awaited<
    ReturnType<typeof host.session.readMessages>
  >["messages"][number];
  let messages: Message[] = [];
  let next: string | null = null;
  let generation = 0;
  const state = await host.state.read();
  if (
    state &&
    typeof state === "object" &&
    !Array.isArray(state) &&
    typeof state.filter === "string"
  )
    filter.value = state.filter;

  function action(label: string, run: () => Promise<void>) {
    const button = document.createElement("button");
    button.textContent = label;
    button.onclick = async () => {
      button.disabled = true;
      try {
        await run();
      } catch {
        status.textContent = "操作未完成。请检查当前会话和已批准的权限。";
      } finally {
        button.disabled = false;
      }
    };
    return button;
  }
  function render() {
    list.replaceChildren();
    for (const message of messages.filter((item) =>
      item.text.includes(filter.value),
    )) {
      const row = document.createElement("li");
      row.dataset.message = message.id;
      const text = document.createElement("p");
      text.textContent = message.text + (message.truncated ? "…" : "");
      const actions = document.createElement("div");
      actions.className = "actions";
      if (settings.showRole) {
        const role = document.createElement("small");
        role.textContent = message.role === "user" ? "用户" : "助手";
        row.append(role);
      }
      row.append(text, actions);
      if (can("navigation.revealMessage"))
        actions.append(
          action("定位原消息", async () => {
            await host.navigation.revealMessage({ messageId: message.id });
          }),
        );
      if (message.text && can("composer.insert"))
        actions.append(
          action("引用到草稿", async () => {
            await host.composer.insert({
              text: String(settings.quotePrefix) + message.text,
            });
            status.textContent = "已追加到草稿";
          }),
        );
      for (const tool of message.tools) {
        const detail = document.createElement("pre");
        actions.append(
          action("查看工具 " + tool.name, async () => {
            const record = await host.session.readTool({
              messageId: message.id,
              partId: tool.partId,
            });
            detail.textContent = JSON.stringify(record, null, 2);
          }),
        );
        row.append(detail);
      }
      list.append(row);
    }
    more.hidden = !next;
  }
  async function refresh() {
    const active = ++generation;
    // Drop the previous projection before asking the host about the current binding.
    messages = [];
    next = null;
    if (can("session.readSummary")) summary.textContent = "";
    render();
    try {
      const [info, page] = await Promise.all([
        can("session.readSummary") ? host.session.readSummary() : null,
        showMessages ? host.session.readMessages({ limit: pageSize }) : null,
      ]);
      if (active !== generation) return;
      if (can("session.readSummary")) {
        summary.textContent = info
          ? info.title + " · " + info.messageCount + " 条消息"
          : "当前没有打开的会话";
      }
      if (page) {
        messages = page.messages;
        next = page.nextCursor;
        status.textContent = "";
        render();
      }
    } catch {
      if (active === generation) status.textContent = "当前会话暂不可读。";
    }
  }
  more.onclick = async () => {
    if (!next || more.disabled) return;
    const active = generation;
    more.disabled = true;
    try {
      const page = await host.session.readMessages({
        cursor: next,
        limit: pageSize,
      });
      if (active !== generation) return;
      messages.push(...page.messages);
      next = page.nextCursor;
      render();
    } catch {
      if (active === generation)
        status.textContent = "记录已变化，请刷新后再试。";
    } finally {
      more.disabled = false;
    }
  };
  filter.oninput = () => {
    render();
    void host.state.write({ filter: filter.value }).catch(() => {
      status.textContent = "未能保存筛选条件。";
    });
  };
  await refresh();
  if (can("session.readSummary") || showMessages) {
    // The first notification is the current cursor. Later changes invalidate the projection.
    let initial = true;
    await host.session.subscribe(() => {
      if (initial) {
        initial = false;
        return;
      }
      void refresh();
    });
  }
}

void openRecords().catch(() => {
  document.querySelector("#status")!.textContent = "当前视图尚未连接到会话。";
});
