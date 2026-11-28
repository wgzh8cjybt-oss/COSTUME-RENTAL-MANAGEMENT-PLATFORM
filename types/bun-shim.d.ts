// Stop-gap typings so `tsc --noEmit` works where `bun-types` cannot be installed.
// Delete this file once `@types/bun` is a devDependency.
declare module "bun" {
  export class SQL {
    constructor(options: string | { url: string; max?: number });
    unsafe(query: string, params?: unknown[]): Promise<unknown[]>;
    begin<T>(fn: (tx: SQL) => Promise<T>): Promise<T>;
    close(): Promise<void>;
  }
  export function sleep(ms: number): Promise<void>;
  export function serve(options: {
    port?: number;
    hostname?: string;
    fetch(request: Request): Response | Promise<Response>;
  }): { port: number; hostname: string; stop(closeActiveConnections?: boolean): void };
}

declare module "bun:test" {
  // Deliberately loose: the real signatures come from bun-types.
  export const describe: (name: string, fn: () => void) => void;
  export const it: (name: string, fn: () => unknown, timeout?: number) => void;
  export const test: typeof it;
  export const expect: (value: unknown) => any;
  export const beforeAll: (fn: () => unknown) => void;
  export const afterAll: (fn: () => unknown) => void;
  export const beforeEach: (fn: () => unknown) => void;
  export const afterEach: (fn: () => unknown) => void;
}
