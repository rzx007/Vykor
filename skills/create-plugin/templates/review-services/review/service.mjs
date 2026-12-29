export function activate(ctx) {
  ctx.provide("review", {
    has({ message: key }, { signal }) {
      return ctx.deps.storage.has({ key }, { signal })
    },
  })
}
