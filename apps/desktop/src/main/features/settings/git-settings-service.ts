import type { GitIdentityEdit } from "@vykor/protocol"
import { detectGit, readGitIdentity, writeGitIdentity } from "@vykor/server"
import type { GitPreferences, LocalGitSettings } from "../../../shared/git-settings-types"
import { getGitPreferences, saveGitPreferences } from "./git-settings-storage"

const native = { kind: "native" } as const

export class GitSettingsService {
  private identitySave: Promise<unknown> = Promise.resolve()

  async readLocal(): Promise<LocalGitSettings> {
    const preferences = getGitPreferences()
    const errors: string[] = []
    const [desktopGit, globalIdentity] = await Promise.all([
      detectGit(native),
      readGitIdentity("global", undefined, native).catch((error: unknown) => {
        errors.push(error instanceof Error ? error.message : String(error))
        return null
      }),
    ])
    return { preferences, desktopGit, globalIdentity, errors }
  }

  async updatePreferences(input: { preferences: GitPreferences; expected: GitPreferences }) {
    if (input.preferences.worktreeRoot !== input.expected.worktreeRoot)
      throw new Error("新任务目录由后台管理，旧目录位置仅供查看。")
    return saveGitPreferences(input.preferences, input.expected)
  }
  updateLocalIdentity(input: GitIdentityEdit): Promise<LocalGitSettings> {
    const save = this.identitySave.then(async () => {
      await writeGitIdentity({ ...input, scope: "global" }, undefined, native)
      return this.readLocal()
    })
    this.identitySave = save.catch(() => undefined)
    return save
  }

}

export const gitSettingsService = new GitSettingsService()
