import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { VykorClient, type OrdinarySessionCreateInput } from "@rzx/client";

const { VYKOR_BASE_URL, VYKOR_TOKEN, VYKOR_PROJECT_ID } = process.env;
const [recordPath, text = "请回复一句简短的问候。"] = process.argv.slice(2);
if (!VYKOR_BASE_URL || !VYKOR_TOKEN || !VYKOR_PROJECT_ID || !recordPath)
  throw new Error("请提供 VYKOR_BASE_URL、VYKOR_TOKEN、VYKOR_PROJECT_ID，并传入请求记录文件路径。");

const client = new VykorClient({ baseUrl: VYKOR_BASE_URL, token: VYKOR_TOKEN });
const request = { signal: AbortSignal.timeout(15_000) };
type RequestRecord = { creation: OrdinarySessionCreateInput; inputID: string; text: string };
let saved: RequestRecord;
try {
  saved = JSON.parse(readFileSync(recordPath, "utf8")) as RequestRecord;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  saved = {
    creation: await client.session.prepare({ sessionID: "ordinary-" + randomUUID(), projectId: VYKOR_PROJECT_ID, location: "current" as const }, request),
    inputID: "ordinary-" + randomUUID(), text,
  };
  writeFileSync(recordPath, JSON.stringify(saved, null, 2), { flag: "wx", mode: 0o600 });
}
saved.creation = await client.session.prepare(saved.creation, request);

const creation = await client.session.reconcileCreation(saved.creation, request);
if (creation.status === "unknown") throw new Error("原创建结果仍待核对。");
const { session } = creation.status === "created" ? creation : await client.session.create(saved.creation, request);
console.log("会话", session.id, session.cwd);

const prompt = { recovery: saved.creation.recovery, sessionID: session.id, inputID: saved.inputID, text: saved.text };
const known = await client.session.reconcilePrompt(prompt, request);
if (known.status === "unknown") throw new Error("原发送结果仍待核对。");
const receipt = known.status === "admitted" ? known : await client.session.prompt(prompt, request);
console.log("已受理", receipt);

if (receipt.runID) {
  const { run, messages } = await client.session.waitForRun({
    sessionID: session.id,
    runID: receipt.runID,
  }, { signal: AbortSignal.timeout(60_000) });
  for (const { message, parts } of messages) {
    if (message.role !== "assistant") continue;
    for (const part of parts)
      if (part.type === "text" && part.text) console.log(part.text);
  }
  console.log("运行状态", run.status);
}
