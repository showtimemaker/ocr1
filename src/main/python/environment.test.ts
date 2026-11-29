import { copyFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tar from 'tar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PYTHON_BUILD,
  PYTHON_ENVIRONMENT_NAME,
  PYTHON_VERSION,
  checkPythonEnvironment,
  ensurePythonEnvironment,
  getPythonDownloadUrl,
  getStandaloneAssetName,
  removePythonEnvironment,
  runPythonEnvironment
} from './environment'

const temporaryDirectories: string[] = []

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocr1-python-test-'))
  temporaryDirectories.push(directory)
  return directory
}

async function writeFakePython(rootDir: string, version = PYTHON_VERSION): Promise<string> {
  const binDir = join(rootDir, 'bin')
  await mkdir(binDir, { recursive: true })
  const executable = join(binDir, 'python3')
  await writeFile(
    executable,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Python ${version}"; exit 0; fi\nprintf '%s' "$*"\n`,
    'utf8'
  )
  await chmod(executable, 0o755)
  return executable
}

async function createFixtureArchive(directory: string): Promise<string> {
  const sourceDir = join(directory, 'source')
  await mkdir(join(sourceDir, 'python', 'bin'), { recursive: true })
  await writeFakePython(join(sourceDir, 'python'), PYTHON_VERSION)

  const archivePath = join(directory, 'fixture.tar.gz')
  await tar.c(
    {
      cwd: sourceDir,
      file: archivePath,
      gzip: true
    },
    ['python']
  )
  return archivePath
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
  vi.restoreAllMocks()
})

describe('standalone Python build configuration', () => {
  it('maps the macOS Apple Silicon release asset', () => {
    expect(getStandaloneAssetName('darwin', 'arm64')).toBe(
      `cpython-${PYTHON_VERSION}+${PYTHON_BUILD}-aarch64-apple-darwin-install_only.tar.gz`
    )
  })

  it('maps macOS Intel, Windows, and Linux release assets', () => {
    expect(getStandaloneAssetName('darwin', 'x64')).toContain('-x86_64-apple-darwin-')
    expect(getStandaloneAssetName('win32', 'x64')).toContain('-x86_64-pc-windows-msvc-')
    expect(getStandaloneAssetName('linux', 'arm64')).toContain('-aarch64-unknown-linux-gnu-')
  })

  it('rejects unsupported architectures', () => {
    expect(() => getStandaloneAssetName('freebsd', 'x64')).toThrow(
      'Unsupported Python build platform'
    )
  })

  it('builds the exact python-build-standalone download URL', () => {
    const asset = getPythonDownloadUrl('darwin', 'arm64')
    expect(asset.assetName).toContain(PYTHON_ENVIRONMENT_NAME)
    expect(asset.assetUrl).toBe(
      `https://github.com/astral-sh/python-build-standalone/releases/download/20261124/${asset.assetName}`
    )
  })
})

describe('Python environment checks', () => {
  it('reports a missing environment', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = join(directory, PYTHON_ENVIRONMENT_NAME)

    const status = await checkPythonEnvironment(rootDir, {
      platform: 'darwin',
      arch: 'arm64'
    })

    expect(status.ok).toBe(false)
    expect(status.exists).toBe(false)
    expect(status.state).toBe('missing')
  })

  it('reports a valid Python executable', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory)

    const status = await checkPythonEnvironment(directory, {
      platform: 'darwin',
      arch: 'arm64'
    })

    expect(status.ok).toBe(true)
    expect(status.healthy).toBe(true)
    expect(status.version).toBe(PYTHON_VERSION)
  })

  it('reports an executable from a different Python version', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory, '3.14.8')

    const status = await checkPythonEnvironment(directory, {
      platform: 'darwin',
      arch: 'arm64'
    })

    expect(status.ok).toBe(false)
    expect(status.state).toBe('invalid')
  })
})

describe('Python environment creation and repair', () => {
  it('downloads, extracts, verifies, and recreates a deleted environment', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = join(directory, PYTHON_ENVIRONMENT_NAME)
    const archivePath = await createFixtureArchive(directory)
    const downloadArchive = vi.fn(async (url: string, destination: string) => {
      expect(url).toContain(PYTHON_ENVIRONMENT_NAME)
      await copyFile(archivePath, destination)
    })

    const first = await ensurePythonEnvironment(rootDir, {
      platform: 'darwin',
      arch: 'arm64',
      downloadArchive
    })

    expect(first.ok).toBe(true)
    expect(first.repaired).toBe(true)
    expect(downloadArchive).toHaveBeenCalledTimes(1)

    await removePythonEnvironment(rootDir)
    const second = await ensurePythonEnvironment(rootDir, {
      platform: 'darwin',
      arch: 'arm64',
      downloadArchive
    })

    expect(second.ok).toBe(true)
    expect(second.repaired).toBe(true)
    expect(downloadArchive).toHaveBeenCalledTimes(2)

    const running = await runPythonEnvironment(rootDir, ['hello', 'world'], {
      platform: 'darwin',
      arch: 'arm64',
      runner: async (executable, args) => {
        expect(executable).toBe(join(rootDir, 'bin', 'python3'))
        if (args[0] === '--version') {
          return { stdout: `Python ${PYTHON_VERSION}`, stderr: '' }
        }
        return { stdout: args.join(' '), stderr: '' }
      }
    })
    expect(running.stdout).toBe('hello world')
  })

  it('does not redownload a healthy environment', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory)
    const downloadArchive = vi.fn()

    const status = await ensurePythonEnvironment(directory, {
      platform: 'darwin',
      arch: 'arm64',
      downloadArchive
    })

    expect(status.ok).toBe(true)
    expect(status.repaired).toBe(false)
    expect(downloadArchive).not.toHaveBeenCalled()
  })

  it('force reinstalls an existing environment', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = join(directory, PYTHON_ENVIRONMENT_NAME)
    await writeFakePython(rootDir)
    const archivePath = await createFixtureArchive(directory)
    const downloadArchive = vi.fn(async (_url: string, destination: string) => {
      await copyFile(archivePath, destination)
    })

    const status = await ensurePythonEnvironment(rootDir, {
      platform: 'darwin',
      arch: 'arm64',
      force: true,
      downloadArchive
    })

    expect(status.ok).toBe(true)
    expect(status.repaired).toBe(true)
    expect(downloadArchive).toHaveBeenCalledTimes(1)
  })
})
