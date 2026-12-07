import { Box, CircleAlert, Folder, GitBranch, Info, Monitor, PanelRight, Plus, Search, X } from "lucide-react"
import { useRef, useState, type ReactNode } from "react"

import { StartVisual } from "./start-visual"
import { Popover, PopoverContent, PopoverTrigger } from "@renderer/components/ui/popover"
import { ScrollArea } from "@renderer/components/ui/scroll-area"
import { Separator } from "@renderer/components/ui/separator"
import { Spinner } from "@renderer/components/ui/spinner"
import { Alert, AlertDescription } from "@renderer/components/ui/alert"
import { Button } from "@renderer/components/ui/button"
import { cn } from "@renderer/lib/utils"
import type {
  DesktopDaemonStatus,
  DesktopModel,
  DesktopPluginCatalogEntry,
  DesktopPermissionMode,
  DesktopProject,
  DesktopWorkspaceMode,
} from "@shared/session-types"
import {
  areDesktopAttachmentsSendable,
  type DesktopAttachmentDraft,
} from "@shared/attachment-types"
import type { DesktopContextUsageSnapshot } from "@shared/context-usage-types"
import type { ComposerDocument } from "@renderer/stores/desktop-session/composer-document"
import { NEW_CONVERSATION_SCOPE } from "@renderer/stores/desktop-session/composer-draft-state"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session/store"
import { selectGoalObjective } from "@renderer/stores/desktop-session/goal-actions"
import type { ComposerPickerCommand, ComposerPickerItem } from "../composer/composer-picker"
import { Composer } from "../composer/composer"
import { ModelPicker } from "../composer/model-picker"
import type { ComposerSkill } from "../composer/rich-prompt-input"
import {
  handlePickerMenuKeyDown,
  HeaderIconButton,
  PickerMenuItem,
  StartPickerButton,
} from "../composer/controls"
import { ScopedOperationError } from "./scoped-operation-errors"
import type { LoadStatus, StartPicker } from "../shared/types"
import { resolveModelLabel } from "../shared/utils"
import { pluginMentionsEnabled as defaultPluginMentionsEnabled } from "../composer/plugin-mentions-feature"

type SetupAction =
  "loading" | "retry" | "diagnostics" | "providers" | "model" | "project" | "directory"
const setupActionLabels = {
  retry: "重新加载",
  diagnostics: "检查连接",
  providers: "配置模型",
  project: "选择项目",
  directory: "重新选择项目",
}

export function NewConversationStart({
  draft,
  sending,
  loadStatus,
  daemonStatus,
  projects,
  selectedProject,
  workspaceMode,
  selectedProjectGit,
  branch,
  branches,
  models,
  selectedModel,
  selectedProvider,
  selectedPermissionMode,
  modeChangePending,
  effort,
  operationError,
  creationRecovery,
  skills,
  plugins = [],
  pluginMentionsEnabled = defaultPluginMentionsEnabled,
  commands,
  onCommand,
  goalMode = false,
  onGoalModeChange,
  goalAutoTurns,
  onGoalAutoTurnsChange,
  goalTokenBudget,
  onGoalTokenBudgetChange,
  goalError = null,
  onDismissGoalError,
  attachments,
  attachmentPreparation,
  attachmentInteractionEnabled,
  panelOpen,
  onDraftChange,
  onSubmit,
  onPickFiles,
  onDropFiles,
  onPasteFiles,
  onPasteTextAttachment,
  onCancelAttachment,
  onRetryAttachment,
  onRemoveAttachment,
  onChooseProject,
  onSelectProject,
  onSelectOutsideProject,
  onCheckoutBranch,
  onCreateAndCheckoutBranch,
  onSelectModel,
  onSelectPermissionMode,
  onSelectEffort,
  onTogglePanel,
  onRetryLoad,
  onOpenSettings,
  contextUsage = null,
  onOpenContextUsage,
}: {
  draft: ComposerDocument
  sending: boolean
  loadStatus: LoadStatus
  daemonStatus: DesktopDaemonStatus
  projects: DesktopProject[]
  selectedProject: DesktopProject | null
  workspaceMode: DesktopWorkspaceMode
  selectedProjectGit: boolean
  branch: string | null
  branches: string[]
  models: DesktopModel[]
  selectedModel: string | null
  selectedProvider: string | null
  selectedPermissionMode?: DesktopPermissionMode
  modeChangePending?: boolean
  effort: string | null
  operationError: string | null
  creationRecovery?: ReactNode
  skills: readonly ComposerSkill[]
  plugins?: readonly DesktopPluginCatalogEntry[]
  pluginMentionsEnabled?: boolean
  commands?: readonly ComposerPickerItem[]
  onCommand?: (command: ComposerPickerCommand) => Promise<void>
  goalMode?: boolean
  onGoalModeChange?: (active: boolean) => void
  goalAutoTurns?: number
  onGoalAutoTurnsChange?: (count: number) => void
  goalTokenBudget?: string
  onGoalTokenBudgetChange?: (value: string) => void
  goalError?: string | null
  onDismissGoalError?: () => void
  attachmentPreparation?: { pending: string[]; error: string | null }
  attachments: readonly DesktopAttachmentDraft[]
  attachmentInteractionEnabled: boolean
  panelOpen: boolean
  onDraftChange: (value: ComposerDocument) => void
  onSubmit: (delivery?: "queue" | "steer") => void
  onPickFiles: () => void | Promise<void>
  onDropFiles: (files: readonly File[]) => void | Promise<void>
  onPasteFiles: (files: readonly File[]) => void | Promise<void>
  onPasteTextAttachment: (text: string) => void | Promise<void>
  onCancelAttachment: (draftId: string) => void | Promise<void>
  onRetryAttachment: (draftId: string) => void | Promise<void>
  onRemoveAttachment: (draftId: string) => void | Promise<void>
  onChooseProject: () => void
  onSelectProject: (project: DesktopProject) => void
  onSelectOutsideProject: () => void
  onCheckoutBranch: (branch: string) => Promise<void>
  onCreateAndCheckoutBranch: (branch: string) => Promise<void>
  onSelectModel: (model: DesktopModel) => void
  onSelectPermissionMode: (mode: DesktopPermissionMode) => void
  onSelectEffort: (effort: string) => void
  onTogglePanel: () => void
  onRetryLoad: () => void
  onOpenSettings: (section: "providers" | "diagnostics") => void
  contextUsage?: DesktopContextUsageSnapshot | null
  onOpenContextUsage?: () => void | Promise<boolean | void>
}): React.JSX.Element {
  const annotationCount = useDesktopSessionStore(state => state.composerDraftsByScope[NEW_CONVERSATION_SCOPE]?.browserAnnotations?.length ?? 0)
  const [activePicker, setActivePicker] = useState<StartPicker | "model" | null>(null)
  const [avatarName] = useState(() => crypto.randomUUID())
  const [projectQuery, setProjectQuery] = useState("")
  const projectPickerTriggerRef = useRef<HTMLButtonElement>(null)
  const [branchQuery, setBranchQuery] = useState("")
  const [creatingBranch, setCreatingBranch] = useState(false)
  const visibleProjects = projects.filter((project) =>
    project.name.toLocaleLowerCase().includes(projectQuery.trim().toLocaleLowerCase())
  )
  const normalizedBranchQuery = branchQuery.trim()
  const branchItems = branches ?? []
  const visibleBranches = branchItems.filter((item) =>
    item.toLocaleLowerCase().includes(normalizedBranchQuery.toLocaleLowerCase())
  )
  const canCreateBranch =
    normalizedBranchQuery.length > 0 && !branchItems.some((item) => item === normalizedBranchQuery)
  const isGitProject = selectedProjectGit
  const modelLabel = resolveModelLabel(models, selectedModel, selectedProvider)

  const closePicker = (): void => setActivePicker(null)
  const canClearProject =
    workspaceMode === "project" && selectedProject !== null && loadStatus !== "loading"
  const clearProjectSelection = (): void => {
    onSelectOutsideProject()
    setProjectQuery("")
    closePicker()
  }
  let setupStep: { message: string; action: SetupAction } | null = null
  if (loadStatus === "error") {
    setupStep = { message: "工作区加载失败，草稿已保留。", action: "retry" }
  } else if (daemonStatus.phase === "error") {
    setupStep = { message: "后台连接中断，请检查连接。", action: "diagnostics" }
  } else if (
    loadStatus !== "ready" ||
    ["discovering", "connecting", "starting"].includes(daemonStatus.phase)
  ) {
    setupStep = { message: "正在加载项目与模型…", action: "loading" }
  } else if (models.length === 0) {
    setupStep = { message: "连接模型服务后即可开始对话。", action: "providers" }
  } else if (
    !models.some(
      (model) =>
        model.id === selectedModel && (!selectedProvider || model.providerName === selectedProvider)
    )
  ) {
    setupStep = {
      message: selectedModel
        ? `找不到与当前选择匹配的模型「${selectedModel}」。`
        : "尚未选择模型。",
      action: "model",
    }
  } else if (workspaceMode === "project" && !selectedProject) {
    setupStep = { message: "选择工作位置后即可开始。", action: "project" }
  } else if (workspaceMode === "project" && !selectedProject?.available) {
    setupStep = { message: "项目目录不可用，请重新选择。", action: "directory" }
  }
  const setupFailed = setupStep?.action === "retry" || setupStep?.action === "diagnostics"
  const setupWarning = setupFailed || setupStep?.action === "directory" ||
    (setupStep?.action === "model" && Boolean(selectedModel))
  const SetupIcon = setupWarning ? CircleAlert : Info

  return (
    <div className="relative min-h-0 min-w-0 flex-1 overflow-x-hidden px-5 py-5">
      {selectedProject && !panelOpen ? (
        <div className="absolute top-4 right-4">
          <HeaderIconButton label="展开工具面板" onClick={onTogglePanel}>
            <PanelRight />
          </HeaderIconButton>
        </div>
      ) : null}
      <div className="mx-auto flex h-full w-full max-w-190 min-w-0 flex-col items-center justify-center pb-[5vh]">
        <div className="mb-7 flex max-w-full min-w-0 flex-col items-center px-2 text-center">
          <StartVisual name={avatarName} />
          <h2 className="max-w-full text-[length:var(--ui-font-size-display)] leading-9 font-medium wrap-break-word text-foreground">
            {selectedProject ? (
              <>
                {"要在 "}
                <span className="underline decoration-foreground/25 underline-offset-4">
                  {selectedProject.name}
                </span>{" "}
                中构建什么？
              </>
            ) : workspaceMode === "outside_project" ? (
              "今天想做什么？"
            ) : (
              "今天想构建什么？"
            )}
          </h2>
        </div>

        <div className="relative w-full min-w-0">
          <div className="mx-3 mb-2 space-y-2">
            <ScopedOperationError error={operationError} />
            {creationRecovery}
            <ScopedOperationError error={goalError} onDismiss={onDismissGoalError} />
          </div>
          {setupStep ? (
            <Alert
              role={setupFailed ? "alert" : "status"}
              aria-label="开始前准备"
              className="mx-3 w-auto rounded-none rounded-t-2xl border-0 border-b border-border/60 bg-muted-foreground/5 px-2.5 py-1"
            >
              <div className="flex min-h-8 flex-wrap items-center justify-end gap-x-3 gap-y-1">
                <div className="flex min-w-0 flex-auto basis-32 items-start gap-2">
                  {setupStep.action === "loading" ? (
                    <Spinner aria-hidden className="mt-0.5 shrink-0 text-muted-foreground motion-reduce:animate-none" />
                  ) : (
                    <SetupIcon
                      aria-hidden
                      strokeWidth={1.75}
                      className={cn(
                        "mt-0.5 size-4 shrink-0",
                        setupWarning ? "text-status-warning" : "text-muted-foreground"
                      )}
                    />
                  )}
                  <AlertDescription className="min-w-0 text-xs leading-5 wrap-anywhere text-foreground">
                    {setupStep.message}
                  </AlertDescription>
                </div>
                {setupStep.action === "model" ? (
                  <ModelPicker
                    open={activePicker === "model"}
                    onOpenChange={(open) => setActivePicker(open ? "model" : null)}
                    models={models}
                    selectedModel={selectedModel}
                    selectedProvider={selectedProvider}
                    modelLabel="选择模型"
                    onSelectModel={onSelectModel}
                    triggerClassName="shrink-0 font-medium text-foreground"
                  />
                ) : setupStep.action !== "loading" ? (
                  <Button
                    type="button"
                    variant="ghost"
                    shape="pill"
                    className="px-2 text-xs"
                    onClick={() => {
                      switch (setupStep.action) {
                        case "retry":
                          onRetryLoad()
                          break
                        case "diagnostics":
                          onOpenSettings("diagnostics")
                          break
                        case "providers":
                          onOpenSettings("providers")
                          break
                        case "project":
                          setActivePicker("project")
                          break
                        case "directory":
                          onChooseProject()
                          break
                      }
                    }}
                  >
                    {setupActionLabels[setupStep.action]}
                  </Button>
                ) : null}
              </div>
            </Alert>
          ) : null}
          <div
            className={cn(
              "mx-3 flex h-10 min-w-0 items-center gap-0.5 overflow-hidden bg-muted-foreground/5 px-2.5 pt-1",
              !setupStep && "rounded-t-2xl"
            )}
          >
            <div className="group/project relative min-w-0">
              {canClearProject ? (
                <Button
                  type="button"
                  variant="ghost"
                  shape="circle"
                  size="icon-sm"
                  aria-label="取消选择项目"
                  title="取消选择项目"
                  className="absolute inset-y-0 left-0.75 my-auto text-muted-foreground"
                  onClick={() => {
                    clearProjectSelection()
                    projectPickerTriggerRef.current?.focus()
                  }}
                >
                  <Folder className="group-hover/project:hidden group-focus-visible/button:hidden [@media(hover:none)]:hidden" />
                  <X className="hidden group-hover/project:block group-focus-visible/button:block [@media(hover:none)]:block" />
                </Button>
              ) : null}
              <Popover
                open={activePicker === "project"}
                onOpenChange={(open) => setActivePicker(open ? "project" : null)}
              >
                <PopoverTrigger
                  render={
                    <StartPickerButton
                      ref={projectPickerTriggerRef}
                      className={canClearProject ? "pl-7.5" : undefined}
                      label={
                        loadStatus === "loading"
                          ? "加载项目..."
                          : workspaceMode === "outside_project"
                            ? "不在项目中工作"
                            : (selectedProject?.name ?? "选择项目")
                      }
                      expanded={activePicker === "project"}
                    >
                      {workspaceMode === "outside_project" ? <X /> : !canClearProject && <Folder />}
                    </StartPickerButton>
                  }
                />
                <PopoverContent
                  role="menu"
                  onKeyDown={handlePickerMenuKeyDown}
                  side="top"
                  align="start"
                  sideOffset={8}
                  className="w-72.5 gap-0 rounded-xl p-1.5 shadow-lg ring-1 ring-black/10"
                >
                  <label className="flex h-9 items-center gap-2 px-2 text-ui-muted">
                    <Search className="size-3.5 shrink-0" />
                    <span className="sr-only">搜索项目</span>
                    <input
                      autoFocus
                      value={projectQuery}
                      placeholder="搜索项目"
                      onChange={(event) => setProjectQuery(event.target.value)}
                      className="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-placeholder"
                    />
                  </label>
                  <ScrollArea
                    horizontal={false}
                    className="max-h-44"
                    viewportClassName="max-h-44 flex-none"
                    contentClassName="py-0.5"
                  >
                    {visibleProjects.map((project) => (
                      <PickerMenuItem
                        key={project.path}
                        selected={project.path === selectedProject?.path}
                        onClick={() => {
                          onSelectProject(project)
                          setProjectQuery("")
                          closePicker()
                        }}
                      >
                        <Folder />
                        <span className="min-w-0 flex-1 truncate">{project.name}</span>
                      </PickerMenuItem>
                    ))}
                    {visibleProjects.length === 0 ? (
                      <p className="px-2 py-5 text-center text-xs text-ui-muted">没有匹配的项目</p>
                    ) : null}
                  </ScrollArea>
                  <div className="mt-1 pt-1">
                    <Separator className="mb-1" />
                    <PickerMenuItem
                      onClick={() => {
                        onChooseProject()
                        closePicker()
                      }}
                    >
                      <Plus />
                      <span>选择其他文件夹</span>
                    </PickerMenuItem>
                    <Separator className="my-1" />
                    <PickerMenuItem
                      selected={workspaceMode === "outside_project"}
                      onClick={clearProjectSelection}
                    >
                      <X />
                      <span>不在项目中工作</span>
                    </PickerMenuItem>
                  </div>
                </PopoverContent>
              </Popover>
            </div>

            <div className="min-w-0 shrink">
              <Popover
                open={activePicker === "runtime"}
                onOpenChange={(open) => setActivePicker(open ? "runtime" : null)}
              >
                <PopoverTrigger
                  render={
                    <StartPickerButton label="本地" expanded={activePicker === "runtime"}>
                      <Monitor />
                    </StartPickerButton>
                  }
                />
                <PopoverContent
                  role="menu"
                  onKeyDown={handlePickerMenuKeyDown}
                  side="top"
                  align="start"
                  sideOffset={8}
                  className="w-44 gap-0 rounded-xl p-1.5 shadow-lg ring-1 ring-black/10"
                >
                  <PickerMenuItem selected onClick={closePicker}>
                    <Monitor />
                    <span>本地</span>
                  </PickerMenuItem>
                  <PickerMenuItem
                    disabled
                    title="沙箱模式将在后续版本接入"
                    onClick={() => undefined}
                  >
                    <Box />
                    <span>沙箱</span>
                    <span className="text-ui-caption ml-auto text-muted-foreground">即将支持</span>
                  </PickerMenuItem>
                </PopoverContent>
              </Popover>
            </div>

            {isGitProject ? (
              <div className="min-w-0">
                <Popover
                  open={activePicker === "branch"}
                  onOpenChange={(open) => setActivePicker(open ? "branch" : null)}
                >
                  <PopoverTrigger
                    render={
                      <StartPickerButton
                        label={branch ?? "选择分支"}
                        expanded={activePicker === "branch"}
                      >
                        <GitBranch />
                      </StartPickerButton>
                    }
                  />
                  <PopoverContent
                    role="menu"
                    onKeyDown={handlePickerMenuKeyDown}
                    side="top"
                    align="start"
                    sideOffset={8}
                    className="w-[320px] gap-0 rounded-xl p-1.5 shadow-lg ring-1 ring-black/10"
                  >
                    <label className="flex h-9 items-center gap-2 px-2 text-ui-muted">
                      <Search className="size-3.5 shrink-0" />
                      <span className="sr-only">搜索分支</span>
                      <input
                        autoFocus
                        value={branchQuery}
                        placeholder={`搜索 ${selectedProject?.name ?? "项目"} 分支`}
                        onChange={(event) => setBranchQuery(event.target.value)}
                        className="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-placeholder"
                      />
                    </label>
                    <div className="text-ui-caption border-b px-2 pt-1 pb-2 text-ui-muted">
                      分支
                    </div>
                    <ScrollArea
                      horizontal={false}
                      className="max-h-56"
                      viewportClassName="max-h-56 flex-none"
                      contentClassName="py-0.5"
                    >
                      {visibleBranches.map((item) => (
                        <PickerMenuItem
                          key={item}
                          selected={item === branch}
                          onClick={() => {
                            if (item !== branch) void onCheckoutBranch(item)
                            setBranchQuery("")
                            closePicker()
                          }}
                        >
                          <GitBranch />
                          <span className="min-w-0 flex-1 truncate">{item}</span>
                        </PickerMenuItem>
                      ))}
                      {visibleBranches.length === 0 ? (
                        <p className="px-2 py-5 text-center text-xs text-ui-muted">
                          没有匹配的分支
                        </p>
                      ) : null}
                    </ScrollArea>
                    {canCreateBranch ? (
                      <div className="mt-1 pt-1">
                        <Separator className="mb-1" />
                        <PickerMenuItem
                          disabled={creatingBranch}
                          onClick={() => {
                            const nextBranch = normalizedBranchQuery
                            setCreatingBranch(true)
                            void onCreateAndCheckoutBranch(nextBranch)
                              .then(() => {
                                setBranchQuery("")
                                closePicker()
                              })
                              .finally(() => setCreatingBranch(false))
                          }}
                        >
                          {creatingBranch ? <Spinner /> : <Plus />}
                          <span className="min-w-0 flex-1 truncate">
                            {"创建并检出 "}
                            {normalizedBranchQuery}
                          </span>
                        </PickerMenuItem>
                      </div>
                    ) : null}
                  </PopoverContent>
                </Popover>
              </div>
            ) : null}
          </div>

          <Composer
            composerScope={NEW_CONVERSATION_SCOPE}
            id="new-conversation-composer"
            className="relative -mt-0.5 w-full"
            textareaClassName="min-h-24 max-h-48 pt-4"
            rows={3}
            draft={draft}
            sending={sending}
            models={models}
            selectedModel={selectedModel}
            selectedProvider={selectedProvider}
            modelLabel={modelLabel}
            permissionMode={selectedPermissionMode}
            modeChangePending={modeChangePending}
            effort={effort}
            skills={skills}
            plugins={plugins}
            pluginMentionsEnabled={pluginMentionsEnabled}
            commands={commands}
            onCommand={onCommand}
            goalMode={goalMode}
            onGoalModeChange={onGoalModeChange}
            goalAutoTurns={goalAutoTurns}
            onGoalAutoTurnsChange={onGoalAutoTurnsChange}
            goalTokenBudget={goalTokenBudget}
            onGoalTokenBudgetChange={onGoalTokenBudgetChange}
            canSubmit={Boolean(
              !setupStep &&
              (goalMode
                ? selectGoalObjective(draft)
                : draft.items.length > 0 || attachments.length > 0 || annotationCount > 0) &&
              areDesktopAttachmentsSendable(attachments) &&
              (selectedProject || workspaceMode === "outside_project")
            )}
            attachments={attachments}
            attachmentPreparation={attachmentPreparation}
            attachmentInteractionEnabled={attachmentInteractionEnabled}
            onDraftChange={onDraftChange}
            onSubmit={onSubmit}
            computerEnabled
            onPickFiles={onPickFiles}
            onDropFiles={onDropFiles}
            onPasteFiles={onPasteFiles}
            onPasteTextAttachment={onPasteTextAttachment}
            onCancelAttachment={onCancelAttachment}
            onRetryAttachment={onRetryAttachment}
            onRemoveAttachment={onRemoveAttachment}
            onSelectModel={onSelectModel}
            onSelectPermissionMode={onSelectPermissionMode}
            onSelectEffort={onSelectEffort}
            contextUsage={contextUsage}
            onOpenContextUsage={onOpenContextUsage}
          />
        </div>
      </div>
    </div>
  )
}
