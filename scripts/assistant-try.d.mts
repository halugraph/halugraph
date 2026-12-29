export interface TryAssistantOptions {
  site: string;
  login?: string;
  password?: string;
  readOnly?: boolean;
  search?: string;
  keep?: boolean;
  browser?: boolean;
  out?: (line: string) => void;
}
export function localSite(raw: string): string;
export function parseArgs(argv: string[]): TryAssistantOptions;
export function tryAssistant(o: TryAssistantOptions): Promise<{ scope: string; tools: string[]; content: string[]; token: string }>;
