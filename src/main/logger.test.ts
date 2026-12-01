import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileLogger } from './logger'

const temporaryDirectories: string[] = []

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocr1-logger-test-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  )
})

describe('FileLogger', () => {
  it('writes structured application log entries', async () => {
    const directory = await makeTemporaryDirectory()
    const logPath = join(directory, 'ocr1.log')
    const logger = new FileLogger(logPath)

    await logger.info('ocr', 'OCR request completed', {
      inputCount: 2,
      elapsedMs: 125
    })

    const text = await logger.readRecent()
    expect(text).toContain('[INFO] [ocr] OCR request completed')
    expect(text).toContain('"inputCount":2')
    expect(text).toContain('"elapsedMs":125')
  })

  it('reads only the latest requested number of lines', async () => {
    const directory = await makeTemporaryDirectory()
    const logger = new FileLogger(join(directory, 'ocr1.log'))

    await logger.info('test', 'line 1')
    await logger.warn('test', 'line 2')
    await logger.error('test', 'line 3')

    const text = await logger.readRecent(2)
    expect(text).not.toContain('line 1')
    expect(text).toContain('line 2')
    expect(text).toContain('line 3')
  })

  it('clears the log file', async () => {
    const directory = await makeTemporaryDirectory()
    const logPath = join(directory, 'ocr1.log')
    const logger = new FileLogger(logPath)

    await logger.info('test', 'before clear')
    await logger.clear()
    await logger.info('test', 'after clear')

    const text = await readFile(logPath, 'utf8')
    expect(text).not.toContain('before clear')
    expect(text).toContain('after clear')
  })

  it('rotates a log that exceeds the configured size', async () => {
    const directory = await makeTemporaryDirectory()
    const logPath = join(directory, 'ocr1.log')
    const logger = new FileLogger(logPath, { maxBytes: 120, retainedFiles: 2 })

    await logger.info('test', 'x'.repeat(100))

    await logger.info('test', 'trigger rotation')

    expect(await stat(`${logPath}.1`).then((fileStat) => fileStat.isFile())).toBe(true)
  })
})
