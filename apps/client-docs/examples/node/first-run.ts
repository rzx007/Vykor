import { VykorClient } from "@rzx/client";

const { VYKOR_BASE_URL, VYKOR_TOKEN, VYKOR_PROJECT_ID } = process.env;
if (!VYKOR_BASE_URL || !VYKOR_TOKEN || !VYKOR_PROJECT_ID) {
  throw new Error("请提供 VYKOR_BASE_URL、VYKOR_TOKEN 和 VYKOR_PROJECT_ID。");
}

const client = new VykorClient({
  baseUrl: VYKOR_BASE_URL,
  token: VYKOR_TOKEN,
  handshakeTimeoutMs: 10_000,
});
const { session } = await client.session.create({
  sessionID: "ordinary-" + crypto.randomUUID(),
  projectId: VYKOR_PROJECT_ID,
  location: "current",
}, { signal: AbortSignal.timeout(15_000) });
console.log("会话", session.id);

const { inputID, runID } = await client.session.prompt({
  sessionID: session.id,
  text: "请用一句话打招呼，无需调用工具。",
}, { signal: AbortSignal.timeout(15_000) });
console.log("已受理", inputID);

if (runID) {
  const { run, messages } = await client.session.waitForRun({
    sessionID: session.id,
    runID,
  }, { signal: AbortSignal.timeout(60_000) });
  console.log("运行状态", run.id, run.status);
  for (const { message, parts } of messages) {
    if (message.role !== "assistant") continue;
    console.log(parts.filter(part => part.type === "text").map(part => part.text).join(""));
  }
  if (run.status !== "completed") process.exitCode = 1;
} else {
  console.log("本次输入的回执没有 Run ID。");
}
