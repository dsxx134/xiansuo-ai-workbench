export const WORKBENCH_APP_URI: string;
export const WORKBENCH_APP_MIME: string;
export const OPEN_PANEL_TOOL_NAME: string;

export interface JsonRpcResponse {
  jsonrpc?: string;
  id?: unknown;
  result?: any;
  error?: { code?: number; message?: string };
}

export function workbenchAppToolDefinition(): Record<string, unknown>;
export function workbenchAppResourceDescriptor(): Record<string, unknown>;
export function loadWorkbenchAppHtml(overridePath?: string): string;
export function handleProxyJsonRpcWithMcpApp(
  msg: Record<string, unknown>,
  sendUpstream: (msg: Record<string, unknown>) => Promise<JsonRpcResponse[]>,
  opts?: { mcpUrl?: string; htmlPath?: string },
): Promise<JsonRpcResponse[]>;
