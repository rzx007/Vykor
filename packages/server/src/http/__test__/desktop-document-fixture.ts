import { randomUUID } from "node:crypto";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_DOCUMENT_HEADER, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect } from "vitest";

export async function openDesktopDocument(
  url: string, token: string, origin: string, projectIds?: string[], clientId = randomUUID(),
) {
  const response = await fetch(url + "/session-access/desktop", {
    method: "POST",
    headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ origin, clientId, projectIds }),
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready\n");
  return {
    id: clientId,
    headers: { origin, [DESKTOP_DOCUMENT_HEADER]: clientId },
    close: () => reader.cancel(),
  };
}
