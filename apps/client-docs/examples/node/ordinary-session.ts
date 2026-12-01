import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { VykorClient, type OrdinarySessionCreateInput } from "@rzx/client";

const { VYKOR_BASE_URL, VYKOR_TOKEN, VYKOR_PROJECT_ID } = process.env;
const [recordPath, text = "请回复一句简短的问候。"] = process.argv.slice(2);
if (!VYKOR_BASE_URL || !VYKOR_TOKEN || !VYKOR_PROJECT_ID || !recordPath)
  throw new Error("请提供 VYKOR_BASE_URL、VYKOR_TOKEN、VYKOR_PROJECT_ID，并传入请求记录文件路径。");

const client = new VykorClient({ baseUrl: VYKOR_BASE_URL, token: VYKOR_TOKEN });
const request = { signal: AbortSignal.timeout(15_000) };
const libraryID = await client.session.library(request);
type RequestRecord = { creation: OrdinarySessionCreateInput; inputID: string; text: string };
let saved: RequestRecord;
try {
  saved = JSON.parse(readFileSync(recordPath, "utf8")) as RequestRecord;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  saved = {
    creation: { libraryID, sessionID: "ordinary-" + randomUUID(), projectId: VYKOR_PROJECT_ID, location: "current" },
    inputID: "ordinary-" + randomUUID(), text,
  };
  writeFileSync(recordPath, JSON.stringify(saved, null, 2), { flag: "wx", mode: 0o600 });
}
if (saved.creation.libraryID !== libraryID) throw new Error("请用原会话库核对这份记录。");

const creation = await client.session.reconcileCreation(saved.creation, request);
if (creation.status === "unknown") throw new Error("原创建结果仍待核对。");
const { session } = creation.status === "created" ? creation : await client.session.create(saved.creation, request);
console.log("会话", session.id, session.cwd);

const prompt = { libraryID, sessionID: session.id, inputID: saved.inputID, text: saved.text };
const known = await client.session.reconcilePrompt(prompt, request);
if (known.status === "unknown") throw new Error("原发送结果仍待核对。");
const receipt = known.status === "admitted" ? known : await client.session.prompt(prompt, request);
console.log("已受理", receipt);

const signal = AbortSignal.timeout(60_000);
for await (const view of client.session.subscribe({ sessionID: session.id, signal })) {
  if (!receipt.runID) break;
  const run = view.runs.find(candidate => candidate.id === receipt.runID);
  if (view.status !== "connected" || !run || run.status === "pending" || run.status === "running") continue;
  const replies = new Set(view.messages.filter(message => message.runId === run.id && message.role === "assistant").map(message => message.id));
  for (const part of view.parts)
    if (replies.has(part.messageId) && part.type === "text" && part.text) console.log(part.text);
  console.log("运行状态", run.status);
  break;
}
