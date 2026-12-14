declare module "@opentui/solid" {
  export namespace JSX {
    export type Element = unknown
  }
}

declare global {
  namespace JSX {
    type Element = unknown
    interface IntrinsicElements {
      box: Record<string, unknown>
      text: Record<string, unknown>
    }
  }
}

export {}
