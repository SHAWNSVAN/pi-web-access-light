export interface ExtractedContent {
  url: string;
  title: string;
  content: string;
  error: string | null;
  mimeType?: string;
  status?: number;
  duration?: number;
}

export interface StoredSearchData {
  id: string;
  type: "search" | "fetch" | "research";
  timestamp: number;
  urls?: ExtractedContent[];
  fetchCache?: unknown;
  urlMetadata?: unknown;
  fetchCacheError?: string;
}

export function generateId(): string;
export function storeFetchedContentResult(
  id: string,
  data: { id: string; type: "fetch"; timestamp: number; urls: ExtractedContent[] },
): StoredSearchData;
export function getResult(id: string): StoredSearchData | null;
export function clearResults(): void;
export function holdResults(ids: Iterable<string>): void;
export function releaseResults(ids: Iterable<string>): void;
export function loadSessionResults(ctx: unknown): StoredSearchData[];
