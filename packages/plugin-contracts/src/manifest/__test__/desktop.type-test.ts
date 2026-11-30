import type { DesktopContributionManifest } from "@vykor/plugin-contracts/desktop";

const page = { id: "page", title: "Page", html: "./page.html" };

({
  schemaVersion: 1,
  slots: {
    "settings.extension": [
      { ...page, capabilities: ["render"] },
      // @ts-expect-error Settings pages have no session access.
      { ...page, capabilities: ["session.readContent"] },
    ],
    "conversation.view": [{ ...page, capabilities: ["session.readContent"] }],
    "shell.floating": [
      { ...page, followSession: true, capabilities: ["session.readSummary"] },
      // @ts-expect-error Session access requires the floating page to follow the session.
      { ...page, capabilities: ["session.readSummary"] },
    ],
    "start.visual": [
      // @ts-expect-error A start visual must choose exactly one primary resource.
      { ...page, image: "./image.png" },
    ],
  },
} satisfies DesktopContributionManifest);
