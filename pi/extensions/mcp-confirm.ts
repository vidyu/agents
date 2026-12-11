/**
 * MCP Confirm - Ask before any MCP tool call
 *
 * Prompts for confirmation before calling any MCP tool.
 * Options: Allow once, Allow server for session, Deny.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const sessionApproved = new Set<string>();

  pi.on("session_start", async () => {
    sessionApproved.clear();
  });

  pi.on("tool_call", async (event, ctx) => {
    // Gate both the mcp proxy tool and direct mcp_ tools
    const isMcpProxy = event.toolName === "mcp" && event.input.tool;
    const isDirectMcp = event.toolName.startsWith("mcp_");
    if (!isMcpProxy && !isDirectMcp) return;
    if (!ctx.hasUI) return; // Allow MCP calls in headless/subagent mode (tool restrictions already apply)

    // Extract server and tool name
    const toolDisplay = isMcpProxy ? String(event.input.tool) : event.toolName;
    const parts = toolDisplay.split("_");
    const server = parts.slice(0, 2).join("_");

    if (sessionApproved.has(server)) return;

    const argsPreview = JSON.stringify(event.input);
    const display = argsPreview.length > 150 ? argsPreview.slice(0, 150) + "…" : argsPreview;

    const options = ["Allow once", `Allow ${server} for session`, "Deny"];
    const choice = await ctx.ui.select(`🔌 ${toolDisplay}\n   ${display}`, options);

    if (choice === options[0]) return;
    if (choice === options[1]) {
      sessionApproved.add(server);
      return;
    }
    return { block: true, reason: `User denied MCP call: ${event.toolName}` };
  });
}
