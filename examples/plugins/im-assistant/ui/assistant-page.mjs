const statusElement = document.querySelector("#status");
const excerpt = document.querySelector("#excerpt");
const drafts = new Map();
let currentThread;
const chatList = document.querySelector("#chat-list");
const messages = document.querySelector("#messages");
const input = document.querySelector("#input");
const suggestion = document.querySelector("#suggestion");
const applySuggestion = document.querySelector("#apply-suggestion");
const askButton = document.querySelector("#ask");
const polishButton = document.querySelector("#polish");
const cancelButton = document.querySelector("#cancel");
const clearButton = document.querySelector("#clear-assistant");
const assistantStatus = document.querySelector("#assistant-status");
const modelStatus = document.querySelector("#model-status");
let controller;
let deps;

function showStatus(message) {
  statusElement.textContent = message;
}

function appendMessage(role, content) {
  const item = document.createElement("article");
  item.className = `message message-${role}`;
  const label = document.createElement("strong");
  label.textContent = role === "user" ? "你" : "助手建议";
  const text = document.createElement("p");
  text.textContent = content;
  item.append(label, text);
  messages.append(item);
}

function render(snapshot) {
  if (currentThread !== snapshot.activeId) {
    if (currentThread) drafts.set(currentThread, { input: input.value, excerpt: excerpt.value });
    currentThread = snapshot.activeId;
    const draft = drafts.get(currentThread);
    input.value = draft?.input ?? "";
    excerpt.value = draft?.excerpt ?? "";
  }
  chatList.replaceChildren();
  for (const thread of snapshot.threads) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = thread.id === snapshot.activeId ? "chat active" : "chat";
    button.textContent = thread.title;
    button.setAttribute("aria-current", thread.id === snapshot.activeId ? "page" : "false");
    button.addEventListener("click", () => {
      controller.switchThread(thread.id);
      suggestion.value = "";
      applySuggestion.disabled = true;
      showStatus("已切换聊天。正在进行的请求不会写回旧聊天。");
    });
    chatList.append(button);
  }

  const thread = snapshot.threads.find(item => item.id === snapshot.activeId);
  messages.replaceChildren();
  for (const message of thread?.messages ?? []) appendMessage(message.role, message.content);
  if (!thread?.messages.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "输入一段背景或问题，助手只会在这里提供分析建议。";
    messages.append(empty);
  }
  messages.scrollTop = messages.scrollHeight;
  document.querySelector("#new-chat").disabled = false;
  askButton.disabled = !deps?.assistant?.ask || snapshot.busy;
  polishButton.disabled = !deps?.model?.generate || snapshot.busy || !input.value.trim();
  cancelButton.disabled = !snapshot.canCancel;
  clearButton.disabled = !deps?.assistant?.reset || snapshot.busy;
}

function errorMessage(error) {
  return error instanceof Error && error.message ? error.message : "请求没有完成，请检查宿主连接后重试。";
}

document.querySelector("#new-chat").addEventListener("click", () => {
  if (!controller) return;
  controller.addThread();
  input.value = "";
  suggestion.value = "";
  applySuggestion.disabled = true;
  showStatus("已新建聊天。助手会独立记住当前聊天的最近 12 轮。");
});

document.querySelector("#composer").addEventListener("submit", async event => {
  event.preventDefault();
  if (!controller || askButton.disabled) return;
  const text = input.value.trim();
  if (!text) return;
  const originalInput = input.value;
  const activeId = controller.getSnapshot().activeId;
  showStatus("正在请求助手建议…");
  const originalExcerpt = excerpt.value;
  const result = await controller.ask(text, originalExcerpt.trim());
  if (controller.getSnapshot().activeId !== activeId) return;
  if (result.status === "done") {
    if (input.value === originalInput) input.value = "";
    if (excerpt.value === originalExcerpt) excerpt.value = "";
    showStatus("建议已显示在本页，没有发送给聊天对象。");
  } else if (result.status === "failed") showStatus(errorMessage(result.error));
  else if (result.status === "unavailable") showStatus("此插件未获准使用助手服务。");
  render(controller.getSnapshot());
});

polishButton.addEventListener("click", async () => {
  const text = input.value.trim();
  if (!text) return;
  const activeId = controller.getSnapshot().activeId;
  showStatus("正在生成草稿润色建议…");
  const result = await controller.polish(text);
  if (controller.getSnapshot().activeId !== activeId) return;
  if (result.status === "done") {
    suggestion.value = result.text;
    applySuggestion.disabled = false;
    showStatus("润色结果是建议草稿。检查后可手动采用，不会自动提交。");
  } else if (result.status === "failed") showStatus(errorMessage(result.error));
  else if (result.status === "unavailable") showStatus("此插件未获准使用模型服务。");
  render(controller.getSnapshot());
});

applySuggestion.addEventListener("click", () => {
  input.value = suggestion.value;
  suggestion.value = "";
  applySuggestion.disabled = true;
  input.focus();
  render(controller.getSnapshot());
  showStatus("草稿已放入输入框，仍需你手动检查和提交给助手。");
});

cancelButton.addEventListener("click", () => {
  controller.cancel();
  showStatus("已取消当前请求。迟到的结果会被丢弃。");
});

clearButton.addEventListener("click", async () => {
  suggestion.value = "";
  applySuggestion.disabled = true;
  showStatus("正在清空当前助手…");
  const activeId = controller.getSnapshot().activeId;
  const result = await controller.clearAssistant();
  if (controller.getSnapshot().activeId !== activeId) return;
  if (result.status === "done") showStatus("当前聊天已清空，旧请求不会写回。");
  else if (result.status === "failed") showStatus("没有收到清空确认，请重试。");
  else if (result.status === "unavailable") showStatus("助手服务不可用，无法清空。");
});

input.addEventListener("input", () => { if (controller) render(controller.getSnapshot()); });
input.addEventListener("keydown", event => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    document.querySelector("#composer").requestSubmit();
  }
});

async function connect() {
  try {
    const context = await window.vykor.connect();
    deps = context.deps ?? {};
    controller = createConversationController(deps, render);
    assistantStatus.textContent = deps.assistant?.ask ? "助手可用" : "助手未授权";
    modelStatus.textContent = deps.model?.generate ? "模型可用" : "模型未授权";
    if (!deps.assistant?.ask && !deps.model?.generate) showStatus("连接成功。可选 AI 服务未授权，因此当前页面保持只读。");
    else showStatus("连接成功。分析和润色都只产生页面内建议，不会替你发送消息。");
    context.signal?.addEventListener("abort", () => {
      controller.cancel();
      showStatus("宿主连接已结束，当前请求已取消。");
    }, { once: true });
    context.onDispose?.(() => controller.cancel());
  } catch (error) {
    askButton.disabled = true;
    polishButton.disabled = true;
    clearButton.disabled = true;
    showStatus(`连接失败：${errorMessage(error)}`);
  }
}

connect();
