declare module "@seedbase/client" {
  export const API_URL: string;

  export class SeedbaseError extends Error {
    statusCode: number | null;
  }

  export interface SeedbaseClientOptions {
    token?: string | null;
    apiUrl?: string;
    configPath?: string | null;
    requestTimeout?: number;
    fetch?: typeof fetch | null;
  }

  export interface GenerateOptions {
    seed?: number | null;
    rows?: number | null;
    format?: string | null;
    rebaseTo?: string | null;
    wait?: boolean;
    timeout?: number;
    pollInterval?: number;
  }

  export class SeedbaseClient {
    constructor(options?: SeedbaseClientOptions);
    token: string;
    apiUrl: string;
    listProjects(): Promise<Array<Record<string, any>>>;
    getProject(projectId: string): Promise<Record<string, any>>;
    listGenerations(projectId: string): Promise<Array<Record<string, any>>>;
    getGeneration(generationId: string): Promise<Record<string, any>>;
    generate(projectId: string, options?: GenerateOptions): Promise<Record<string, any>>;
    exportConfig(projectId: string): Promise<Record<string, any>>;
    importConfig(projectId: string, config: Record<string, any>): Promise<Record<string, any>>;
    download(generationId: string, options?: { format?: string | null }): Promise<Uint8Array>;
  }
}
