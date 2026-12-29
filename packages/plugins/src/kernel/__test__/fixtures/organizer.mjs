export function activate(ctx) {
  ctx.services.watch("bookmarks", () => {});
  ctx.provide("organizer", {
    async has({ message }, { signal }) {
      return ctx.deps.bookmarks.has({ message }, { signal });
    },
  });
}
