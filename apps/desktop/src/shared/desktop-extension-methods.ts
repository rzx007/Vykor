export const desktopExtensionMethodParameters = {
  "host.describe": {},
  "context.read": {},
  "context.subscribe": {},
  "surface.read": {},
  "surface.subscribe": {},
  "session.readSummary": {},
  "session.readMessages": { cursor: "optional page cursor", limit: "1 to 100" },
  "session.readTool": { messageId: "message ID", partId: "tool part ID" },
  "session.subscribe": { active: "optional boolean" },
  "navigation.revealMessage": { messageId: "visible message ID" },
  "composer.insert": { text: "draft text" },
  "settings.read": {},
  "settings.write": { id: "declared field", value: "declared setting value" },
  "view.open": { id: "view ID in this plugin" },
  "view.close": {},
  "state.read": {},
  "state.write": { value: "finite JSON, at most 256 KiB in total per plugin" },
}

export function isDesktopExtensionMethod(
  method: unknown
): method is keyof typeof desktopExtensionMethodParameters {
  return typeof method === "string" && Object.hasOwn(desktopExtensionMethodParameters, method)
}
