import type { AnyRouter } from "@tanstack/react-router"

const to = "/workbench/$contributionKey"

export async function openWorkbench(
  router: AnyRouter,
  contributionKey: string,
  connectionGeneration: number
) {
  const location = { to, params: { contributionKey } }
  if (router.latestLocation.pathname === router.buildLocation(location).pathname) {
    const page = document.getElementById("desktop-workbench")
    const target = page?.querySelector("iframe") ?? page
    target?.focus()
    return
  }
  await router.navigate({
    ...location,
    state: (previous) => ({ ...previous, workbenchConnection: connectionGeneration }),
  })
}

export function closeWorkbench(router: AnyRouter, contributionKey: string) {
  const location = router.buildLocation({ to, params: { contributionKey } })
  if (router.latestLocation.pathname === location.pathname)
    void router.navigate({ to: "/", replace: true })
}
