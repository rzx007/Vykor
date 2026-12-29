export function activate(ctx) {
  ctx.provide("bookmarks", {
    has({ message: key }, { signal }) {
      return ctx.deps.storage.has({ key }, { signal })
    },
  })
}
