import {
  type App,
  applyDocumentTheme,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

export interface ToolResultLike {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export function extractToolPayload<T extends Record<string, unknown>>(
  result: ToolResultLike | null | undefined,
): T | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as T;
  }

  const text = result.content?.find((item) => item.type === "text")?.text;
  if (!text) return null;

  try {
    return JSON.parse(text) as T;
  } catch {
    const firstBrace = text.indexOf("{");
    if (firstBrace >= 0) {
      try {
        return JSON.parse(text.slice(firstBrace)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function extractToolError(
  result: ToolResultLike | null | undefined,
): string | null {
  if (!result?.isError) return null;
  return (
    result.content?.find((item) => item.type === "text")?.text ??
    "Tool call returned an error."
  );
}

export function useStockroomApp<TPayload extends Record<string, unknown>>(
  name: string,
  version = "0.9.0",
) {
  const [payload, setPayload] = useState<TPayload | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext | null>(null);
  const [streamingArgs, setStreamingArgs] = useState<Record<string, unknown> | null>(
    null,
  );

  const { app, isConnected, error } = useApp({
    appInfo: { name, version },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp: App) => {
      createdApp.ontoolinput = (params) => {
        setStreamingArgs((params.arguments as Record<string, unknown>) ?? null);
      };
      createdApp.ontoolinputpartial = (params) => {
        setStreamingArgs((params.arguments as Record<string, unknown>) ?? null);
      };
      createdApp.ontoolcancelled = () => {
        setStreamingArgs(null);
      };
      createdApp.ontoolresult = (result) => {
        setStreamingArgs(null);
        const errText = extractToolError(result as ToolResultLike);
        if (errText) {
          setToolError(errText);
          return;
        }
        const parsed = extractToolPayload<TPayload>(result as ToolResultLike);
        if (parsed) {
          setToolError(null);
          setPayload(parsed);
        } else {
          setToolError("Could not parse structured tool payload.");
        }
      };
      createdApp.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...(prev ?? {}), ...ctx }));
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  useEffect(() => {
    if (!app) return;
    const initial = app.getHostContext() ?? null;
    if (initial) {
      setHostContext((prev) => ({ ...(prev ?? {}), ...initial }));
    }
  }, [app, isConnected]);

  useEffect(() => {
    const theme = hostContext?.theme;
    if (theme === "dark" || theme === "light") {
      document.documentElement.classList.toggle("dark", theme === "dark");
      applyDocumentTheme(theme);
    }
  }, [hostContext?.theme]);

  const insets = hostContext?.safeAreaInsets;
  const safeAreaStyle = insets
    ? {
        paddingTop: insets.top,
        paddingRight: insets.right,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
      }
    : undefined;

  return {
    app,
    isConnected,
    connectionError: error,
    payload,
    setPayload,
    toolError,
    setToolError,
    hostContext,
    streamingArgs,
    safeAreaStyle,
  };
}
