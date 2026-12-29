export function activate(ctx) {
  ctx.provide("bookmarks", {
    async has({ message: resourceKey }, { signal }) {
      return ctx.deps.storage.has({ key: resourceKey }, { signal });
    },
  });
}
