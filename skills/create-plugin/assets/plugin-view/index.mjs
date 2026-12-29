/*! SPDX-License-Identifier: MIT */
// Generated from packages/plugin-view/src/index.ts.
/// <reference lib="dom" />
/** Return the typed desktop API from the page's shared runtime connection. */
export async function connectDesktopHost() {
    const connection = await window.vykor.connect();
    if (!connection.desktop)
        throw new Error("此插件页面没有桌面接口。");
    return connection.desktop;
}
