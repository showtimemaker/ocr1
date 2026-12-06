import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkPythonEnvironment, runPythonEnvironment } from './ocr_python'

const temporaryDirectories: string[] = []

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocr1-binary-test-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true
      })
    )
  )
})

describe('bundled OCR binary', () => {
  it('reports a missing executable', async () => {
    const directory = await makeTemporaryDirectory()
    const status = await checkPythonEnvironment(join(directory, 'ocr1-python'))

    expect(status.ok).toBe(false)
    expect(status.exists).toBe(false)
    expect(status.state).toBe('missing')
  })

  it('reports an existing executable as ready', async () => {
    const directory = await makeTemporaryDirectory()
    const executable = join(directory, 'ocr1-python')
    await writeFile(executable, '#!/bin/sh\nprintf "ok"\n', 'utf8')
    await chmod(executable, 0o755)

    const status = await checkPythonEnvironment(executable)

    expect(status.ok).toBe(true)
    expect(status.state).toBe('ready')
    expect(status.executable).toBe(executable)
  })

  it('runs the executable without environment setup', async () => {
    const directory = await makeTemporaryDirectory()
    const executable = join(directory, 'ocr1-python')
    await writeFile(executable, '#!/bin/sh\nprintf "$*"\n', 'utf8')
    await chmod(executable, 0o755)

    const result = await runPythonEnvironment(executable, ['hello', 'world'])

    expect(result.stdout).toBe('hello world')
  })
})
