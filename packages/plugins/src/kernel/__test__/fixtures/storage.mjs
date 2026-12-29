const saved = new Set(["resource-1"]);

export function activate(ctx) {
  ctx.provide("storage", {
    async has({ key }) {
      return saved.has(key);
    },
  });
}
