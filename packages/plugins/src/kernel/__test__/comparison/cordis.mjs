import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const resolve = createRequire(join(process.env.VYKOR_CHORD_MODULES, "../package.json")).resolve;
for (const name of ["cordis", "@deepseek-ai/cordis"]) {
  const { Context } = await import(pathToFileURL(resolve(name)));
  const root = new Context();
  const log = [];
  try {
    const service = root.plugin({
      name: "organizer", inject: ["bookmarks"],
      apply(ctx) {
        log.push("active");
        for (const n of [1, 2, 3]) ctx.effect(() => async () => {
          log.push("start" + n);
          await sleep(n * 20);
          log.push("end" + n);
        });
      },
    });
    root.provide("bookmarks", { has: async () => true });
    if (service.settle) await service.settle();
    else await service.await();
    await service.dispose();
    console.log(name, log.join(" "));
  } finally {
    await root.fiber.dispose();
  }
}
