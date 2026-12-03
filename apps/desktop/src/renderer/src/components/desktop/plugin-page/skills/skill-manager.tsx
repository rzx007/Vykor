import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Check } from "lucide-react"
import type { DesktopSkillInfo, DesktopSkillSnapshot } from "@shared/skill-types"
import { Alert, AlertDescription } from "@renderer/components/ui/alert"
import { Empty, EmptyHeader, EmptyTitle } from "@renderer/components/ui/empty"
import { Skeleton } from "@renderer/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@renderer/components/motion/tabs"
import { sidebarQuery, useSidebarConnection, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { SkillIcon } from "./skill-controls"
import { SkillDetail } from "./skill-detail"
import { SkillMarketplace } from "./skill-marketplace"

export interface SkillManagerProps {
  query: string
  refreshRequest: number
  projectPath: string
  notify: (message: string) => void
  onTry?: (skill: DesktopSkillInfo) => Promise<void>
}

type SkillCategory =
  | { kind: "standard"; name: "通用" }
  | { kind: "personal"; name: "个人" }
  | { kind: "project"; name: string; path: string }

export function SkillManager(props: SkillManagerProps): React.JSX.Element {
  const connection = useSidebarConnection()
  return connection?.platform
    ? <ConnectedSkillManager key={sidebarQuery.revision()} platform={connection.platform} signal={connection.signal} {...props} />
    : <p role="status">技能暂不可用。{sidebarQuery.reason}</p>
}

function ConnectedSkillManager({
  platform,
  signal,
  query,
  refreshRequest,
  projectPath,
  notify,
  onTry,
}: SkillManagerProps & { platform: NonNullable<SidebarConnection["platform"]>; signal: AbortSignal }): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<DesktopSkillSnapshot | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [mode, setMode] = useState("installed")
  const [category, setCategory] = useState(() => `project:${pathKey(projectPath)}`)
  const requestId = useRef(0)
  const previousRefresh = useRef(refreshRequest)

  const load = useCallback(
    async (announce = false, errorToKeep?: string): Promise<void> => {
      const id = ++requestId.current
      try {
        const result = await platform.runtime.listSkills({ signal })
        if (signal.aborted || id !== requestId.current) return
        setSnapshot(result)
        setError(errorToKeep ?? "")
        if (announce) notify("技能目录已重新加载。")
      } catch (cause) {
        if (!signal.aborted && id === requestId.current) setError(errorToKeep ?? message(cause))
      } finally {
        if (!signal.aborted && id === requestId.current) setLoading(false)
      }
    },
    [platform, notify, signal]
  )

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])
  useEffect(() => {
    if (refreshRequest === previousRefresh.current) return
    previousRefresh.current = refreshRequest
    void load(true)
  }, [load, refreshRequest])

  const skills = snapshot?.skills ?? []
  const project = snapshot?.projects.find((item) => pathKey(item.path) === pathKey(projectPath))
  const categories = useMemo(() => {
    const ordered = snapshot?.projects ?? []
    return [
      ...(project ? [{ kind: "project" as const, ...project }] : []),
      { kind: "standard" as const, name: "通用" as const },
      { kind: "personal" as const, name: "个人" as const },
      ...ordered
        .filter((item) => item !== project)
        .map((item) => ({ kind: "project" as const, ...item })),
    ]
  }, [project, snapshot?.projects])
  const activeCategory = categories.some((item) => categoryId(item) === category)
    ? category
    : categoryId(categories[0] ?? { kind: "personal", name: "个人" })
  const needle = query.trim().toLocaleLowerCase()
  const matches = (skill: DesktopSkillInfo): boolean =>
    !needle ||
    `${skill.name} ${skill.description} ${skill.projectName ?? ""}`
      .toLocaleLowerCase()
      .includes(needle)
  const installed = skills.filter(matches)
  const selected = skills.find((skill) => skill.id === selectedId)

  function skillsFor(item: SkillCategory): DesktopSkillInfo[] {
    return skills.filter(
      (skill) =>
        matches(skill) &&
        (item.kind === "project"
          ? skill.source === "project" && pathKey(skill.projectPath ?? "") === pathKey(item.path)
          : skill.source === item.kind)
    )
  }
  async function remove(skill: DesktopSkillInfo): Promise<string | null> {
    try {
      ++requestId.current
      const next = await platform.skills.removeSkill(skill.id, { expectedContent: skill.content }, { signal })
      if (signal.aborted) return null
      ++requestId.current
      setSnapshot(next)
      setSelectedId(null)
      notify(`${skill.name} ${skill.marketplace ? "已卸载" : "已删除"}。`)
      return null
    } catch (cause) {
      if (signal.aborted) return null
      const failure = message(cause)
      await load(false, failure)
      return failure
    }
  }

  return (
    <Tabs value={mode} onValueChange={setMode} className="flex min-w-0 flex-col gap-5">
      <TabsList
        className="extension-tabs bg-transparent"
        wrapperClassName="w-auto"
        aria-label="技能浏览方式"
      >
        <TabsTrigger value="marketplace" aria-label="浏览市场">
          浏览市场
        </TabsTrigger>
        <TabsTrigger value="installed" aria-label="已安装">
          已安装
        </TabsTrigger>
      </TabsList>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <TabsContent value="marketplace" className="mt-0">
        <SkillMarketplace
          platform={platform}
          signal={signal}
          project={project}
          snapshot={snapshot}
          query={query}
          refreshRequest={refreshRequest}
          onInstalled={(result, status) => {
            ++requestId.current
            setSnapshot(result)
            setError("")
            setLoading(false)
            if (status) notify(status)
          }}
        />
      </TabsContent>
      <TabsContent value="installed" className="mt-0">
        <div className="flex min-w-0 flex-col gap-8">
          {snapshot?.warnings.length ? (
            <Alert>
              <AlertDescription>{snapshot.warnings.join("；")}</AlertDescription>
            </Alert>
          ) : null}
          <section aria-label="已安装技能" className="flex flex-col gap-3">
            {loading ? (
              <div className="grid grid-cols-1 gap-x-8 gap-y-3 md:grid-cols-2">
                {[1, 2, 3, 4, 5, 6].map((id) => (
                  <Skeleton key={id} className="h-14 w-full" />
                ))}
              </div>
            ) : installed.length ? (
              <>
                <SkillRows
                  skills={expanded ? installed : installed.slice(0, 6)}
                  onOpen={setSelectedId}
                />
                {installed.length > 6 ? (
                  <button
                    type="button"
                    className="self-start rounded-sm px-2 py-1 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((value) => !value)}
                  >
                    {expanded
                      ? "收起"
                      : `查看 ${installed
                          .slice(6, 8)
                          .map((skill) => skill.name)
                          .join(
                            "、"
                          )}${installed.length > 7 ? `，另有 ${installed.length - 6} 项` : ""}`}
                  </button>
                ) : null}
              </>
            ) : (
              <Empty className="py-8">
                <EmptyHeader>
                  <EmptyTitle>{needle ? "没有匹配的技能" : "还没有技能"}</EmptyTitle>
                </EmptyHeader>
              </Empty>
            )}
          </section>

          {!loading && skills.length ? (
            <Tabs
              value={activeCategory}
              onValueChange={(value) => setCategory(String(value))}
              className="flex min-w-0 flex-col gap-5"
            >
              <TabsList aria-label="技能来源" className="extension-tabs bg-transparent">
                {categories.map((item) => (
                  <TabsTrigger
                    key={categoryId(item)}
                    value={categoryId(item)}
                    title={item.name}
                    className="max-w-48 min-w-0"
                  >
                    <span className="truncate">{item.name}</span>
                  </TabsTrigger>
                ))}
              </TabsList>
              {categories.map((item) => (
                <TabsContent key={categoryId(item)} value={categoryId(item)} className="mt-0">
                  {skillsFor(item).length ? (
                    <SkillRows skills={skillsFor(item)} onOpen={setSelectedId} />
                  ) : (
                    <p className="py-3 text-sm text-muted-foreground">暂无技能</p>
                  )}
                </TabsContent>
              ))}
            </Tabs>
          ) : null}

          {selected ? (
            <SkillDetail
              skill={selected}
              overriddenByProject={
                selected.source === "personal" &&
                Boolean(
                  project &&
                  skills.some(
                    (skill) =>
                      skill.source === "project" &&
                      skill.projectPath === project.path &&
                      skill.name === selected.name
                  )
                )
              }
              notify={notify}
              onTry={onTry}
              onClose={() => setSelectedId(null)}
              {...(!selected.readOnly ? { onRemove: () => remove(selected) } : {})}
            />
          ) : null}
        </div>
      </TabsContent>
    </Tabs>
  )
}

function SkillRows({
  skills,
  onOpen,
}: {
  skills: DesktopSkillInfo[]
  onOpen: (id: string) => void
}): React.JSX.Element {
  return (
    <div className="grid grid-cols-1 gap-x-8 gap-y-1 md:grid-cols-2">
      {skills.map((skill) => (
        <button
          key={skill.id}
          type="button"
          data-extension-row
          className="group flex min-h-16 min-w-0 items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => onOpen(skill.id)}
          aria-label={`查看 ${skill.name}，${skill.source === "standard" ? "通用" : skill.readOnly ? "只读" : skill.source === "personal" ? "个人" : (skill.projectName ?? "项目")}`}
        >
          <SkillIcon name={skill.name} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm font-medium">{skill.name}</span>
            <span
              className="truncate text-xs leading-5 text-muted-foreground"
              title={skill.description}
            >
              {skill.description}
            </span>
          </span>
          <Check className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      ))}
    </div>
  )
}

function pathKey(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLocaleLowerCase()
}
function categoryId(category: SkillCategory): string {
  return category.kind === "project" ? `project:${pathKey(category.path)}` : category.kind
}
function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : "技能操作失败，请重试。"
}
