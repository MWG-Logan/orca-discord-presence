// The few Node APIs the worker uses. Orca's typings carry no Node types and the plugin has no
// node_modules, so these are declared here for `tsc`; at run time the worker is real Node.

declare module 'node:net' {
  export function createConnection(path: string): unknown
}

declare const process: { platform: string; pid: number; env: Record<string, string | undefined> }
