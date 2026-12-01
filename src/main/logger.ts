import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export type AppLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface AppLogOptions {
  maxBytes?: number
  retainedFiles?: number
}

function formatDetails(details: unknown): string {
  if (details === undefined) {
    return ''
  }
  if (details instanceof Error) {
    return ` ${details.stack ?? `${details.name}: ${details.message}`}`
  }
  if (typeof details === 'string') {
    return ` ${details}`
  }
  try {
    return ` ${JSON.stringify(details)}`
  } catch {
    return ` ${String(details)}`
  }
}

export class FileLogger {
  readonly logPath: string
  private readonly maxBytes: number
  private readonly retainedFiles: number
  private queue: Promise<void> = Promise.resolve()

  constructor(logPath: string, options: AppLogOptions = {}) {
    this.logPath = logPath
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024
    this.retainedFiles = options.retainedFiles ?? 3
  }

  debug(scope: string, message: string, details?: unknown): Promise<void> {
    return this.write('debug', scope, message, details)
  }

  info(scope: string, message: string, details?: unknown): Promise<void> {
    return this.write('info', scope, message, details)
  }

  warn(scope: string, message: string, details?: unknown): Promise<void> {
    return this.write('warn', scope, message, details)
  }

  error(scope: string, message: string, details?: unknown): Promise<void> {
    return this.write('error', scope, message, details)
  }

  private write(
    level: AppLogLevel,
    scope: string,
    message: string,
    details?: unknown
  ): Promise<void> {
    this.queue = this.queue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.logPath), { recursive: true })
        await this.rotateIfNeeded()
        const timestamp = new Date().toISOString()
        const line = `${timestamp} [${level.toUpperCase()}] [${scope}] ${message}${formatDetails(details)}\n`
        await appendFile(this.logPath, line, 'utf8')
      })
    this.queue.catch((error) => {
      console.error('Could not write application log:', error)
    })
    return this.queue
  }

  private async rotateIfNeeded(): Promise<void> {
    try {
      const fileStat = await stat(this.logPath)
      if (fileStat.size < this.maxBytes) {
        return
      }
    } catch {
      return
    }

    await rm(`${this.logPath}.${this.retainedFiles}`, { force: true })
    for (let index = this.retainedFiles - 1; index >= 1; index -= 1) {
      await rename(`${this.logPath}.${index}`, `${this.logPath}.${index + 1}`).catch(
        () => undefined
      )
    }
    await rename(this.logPath, `${this.logPath}.1`)
  }

  async readRecent(lineLimit = 200): Promise<string> {
    await this.queue.catch(() => undefined)
    try {
      const text = await readFile(this.logPath, 'utf8')
      const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
      return lines.slice(-Math.max(1, lineLimit)).join('\n')
    } catch {
      return ''
    }
  }

  async clear(): Promise<void> {
    this.queue = this.queue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.logPath), { recursive: true })
        await rm(this.logPath, { force: true })
      })
    await this.queue
  }
}

export function createAppLogger(userDataDir: string, options?: AppLogOptions): FileLogger {
  return new FileLogger(join(userDataDir, 'ocr1.log'), options)
}
