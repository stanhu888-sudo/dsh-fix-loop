export interface CheckCommandResult {
  readonly command: string
  /** Provenance label for an observed check run. */
  readonly observation?: string
  readonly pending?: boolean
  readonly passed: boolean
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly signalName: string | null
  readonly durationMs: number
  readonly rawOutput: string
  readonly outputTruncated?: boolean
  readonly failureScore: number
  readonly summaryLines: readonly string[]
}

export interface FailingAssertionItem {
  readonly file?: string
  readonly line?: number
  readonly toolchain: string
  readonly category: string
  readonly code?: string
  readonly testName?: string
  readonly message: string
  readonly excerpt: string
}

export interface LocalizedSourceFile {
  readonly file: string
  readonly resolvedPath: string
  readonly isTestFile: boolean
  readonly totalLines: number
  readonly isComplete: boolean
  readonly content: string
  readonly reason: string
  /** Revision of the full source, including when content is only a window. */
  readonly sourceDigest?: string
}
