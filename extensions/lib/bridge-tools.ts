import {
  POLL_TOOL_NAME,
  projectBridgeTools,
  type BridgeToolDef,
  type ProviderToolSource,
} from "@juanbenjumea/pi-agent-runtime/mcp";

export const RESERVED_BRIDGE_TOOL_NAMES: ReadonlySet<string> = new Set([POLL_TOOL_NAME]);

function isBridgableVibeToolName(name: string): boolean {
  const lowered = name.toLowerCase();
  return lowered !== "vibe" && !lowered.startsWith("vibe_") && !lowered.startsWith("vibe-");
}

/** Project Pi tools into bridge definitions, excluding Vibe self-delegation. */
export function projectVibeBridgeTools(sources: readonly ProviderToolSource[]): BridgeToolDef[] {
  return projectBridgeTools(sources, {
    reserved: RESERVED_BRIDGE_TOOL_NAMES,
    exclude: (name) => !isBridgableVibeToolName(name),
  });
}
