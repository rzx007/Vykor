// This must work in a standalone plugin project without a Vykor installation.
export function localServiceOrigins(manifest) {
  const origins = new Set();
  for (const entry of Object.values(manifest.views ?? {})) {
    if (entry.mcpApp) continue;
    const pageUrl = entry.entry?.startsWith("http://") || entry.entry?.startsWith("https://") ? entry.entry : undefined;
    for (const value of [pageUrl, ...(entry.network?.allowedOrigins ?? [])]) {
      if (!value) continue;
      const url = URL.parse(value);
      if (!url || !["http:", "https:"].includes(url.protocol)) continue;
      const host = url.hostname.replace(/\.$/, "");
      if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127(?:\.\d+){3}$/.test(host)) {
        origins.add(url.origin);
      }
    }
  }
  return [...origins].sort();
}

export function warnLocalServices(manifest, id) {
  const origins = localServiceOrigins(manifest);
  if (origins.length) console.warn(`警告：${id} 依赖本机服务（${origins.join("、")}）。安装后将访问使用者自己的电脑。发布前请确认是否需要换成生产地址。`);
}
