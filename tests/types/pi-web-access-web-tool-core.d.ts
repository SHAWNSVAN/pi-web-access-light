export interface WebSearchConfig {
  maxInlineContentChars?: unknown;
  fetch?: {
    defaultMode?: unknown;
    allowedModes?: unknown;
  };
}

export interface FetchModeConfig {
  defaultMode: "readable" | "raw" | "answer" | "extract";
  allowedModes: Array<"readable" | "raw" | "answer" | "extract">;
}

export function loadConfig(): WebSearchConfig;
export function resolveFetchModeConfig(config: WebSearchConfig): FetchModeConfig;
export function getMaxInlineContentChars(config?: WebSearchConfig): number;
