/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

// Injected by vite.config.ts at build time
declare const __APP_VERSION__: string

declare module 'markdown-it-task-lists' {
  const taskLists: (
    md: import('markdown-it').default,
    options?: { enabled?: boolean; label?: boolean; labelAfter?: boolean },
  ) => void
  export default taskLists
}
