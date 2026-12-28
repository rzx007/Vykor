import { session } from "electron"

/** 与工作台内置浏览器 <webview> 的 partition 一致。 */
export const BROWSER_PARTITION = "persist:vykor-browser"

/** 只清内置浏览器的数据：登录状态、网站存储和缓存。应用自身的数据在别的会话里。 */
export async function clearBrowserData(): Promise<void> {
  const browser = session.fromPartition(BROWSER_PARTITION)
  await Promise.all([browser.clearStorageData(), browser.clearCache(), browser.clearAuthCache()])
}
