import type {
  MutableToolRegistry,
  PermissionChecker,
  StreamingMessageClient,
  ToolDefinition,
} from "@vykor/agent-contracts";

interface NativeImageTurn {
  hiddenToolName?: string;
  authorizeDispatch?: () => Promise<boolean>;
}

export function createNativeImageGeneration(
  runAllowsNativeImage: boolean,
  permissionChecker: Pick<PermissionChecker, "checkTool">,
  canUseNetwork: () => boolean | undefined,
) {
  let inputAllowsNativeImage = runAllowsNativeImage;
  let offeredForInput = false;
  let startedForInput = false;

  const checkPermission = async (tool: ToolDefinition): Promise<boolean> => {
    if (canUseNetwork() === false) return false;
    const decision = await permissionChecker
      .checkTool(tool.name, {}, tool.inputSchema)
      .catch(() => undefined);
    return decision?.action === "allow" && canUseNetwork() !== false;
  };

  return {
    acceptInput(allowed: boolean): void {
      inputAllowsNativeImage = allowed;
      offeredForInput = false;
      startedForInput = false;
    },

    observeAttempt(started: boolean): void {
      startedForInput ||= started;
    },

    async prepareTurn(options: {
      registry: Pick<MutableToolRegistry, "get" | "inspect">;
      client: Pick<StreamingMessageClient, "supportsNativeImageGeneration">;
      turnAllowsNativeImage: boolean;
      hiddenTools: readonly string[];
    }): Promise<NativeImageTurn> {
      const { registry, client, turnAllowsNativeImage, hiddenTools } = options;
      const fallback = registry.inspect("ImageGeneration")?.source.kind === "agent"
        ? registry.get("ImageGeneration")
        : undefined;
      if (!fallback) return {};

      const canOffer = client.supportsNativeImageGeneration === true
        && runAllowsNativeImage && inputAllowsNativeImage
        && !startedForInput && turnAllowsNativeImage
        && !hiddenTools.includes(fallback.name)
        && await checkPermission(fallback);
      // A later request for the same input still hides the fallback after an offer.
      if (!canOffer) return offeredForInput ? { hiddenToolName: fallback.name } : {};

      return {
        hiddenToolName: fallback.name,
        async authorizeDispatch() {
          const allowed = await checkPermission(fallback);
          offeredForInput ||= allowed;
          return allowed;
        },
      };
    },
  };
}
