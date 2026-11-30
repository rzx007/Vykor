import { createFileRoute } from "@tanstack/react-router"
import { WorkbenchPage } from "@renderer/components/desktop/layout/main-layout/workbench-page"

export const Route = createFileRoute("/_main/workbench/$contributionKey")({
  component: WorkbenchRoute,
})

function WorkbenchRoute() {
  const { contributionKey } = Route.useParams()
  return <WorkbenchPage key={contributionKey} contributionKey={contributionKey} />
}
