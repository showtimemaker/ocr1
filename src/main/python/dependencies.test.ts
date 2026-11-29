import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PYTHON_DEPENDENCY_MARKER_FILE,
  checkPythonDependencies,
  ensurePythonDependencies,
  runPythonEntry
} from './dependencies'
import { PYTHON_VERSION } from './environment'

const temporaryDirectories: string[] = []

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocr1-python-deps-test-'))
  temporaryDirectories.push(directory)
  return directory
}

async function writeFakePython(rootDir: string): Promise<string> {
  await mkdir(join(rootDir, 'bin'), { recursive: true })
  const executable = join(rootDir, 'bin', 'python3')
  await writeFile(
    executable,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Python ${PYTHON_VERSION}"; exit 0; fi\nprintf '%s' "$*"\n`,
    'utf8'
  )
  await chmod(executable, 0o755)
  return executable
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

describe('Python dependency checks', () => {
  it('reports missing requirements and missing dependency marker', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory)

    const status = await checkPythonDependencies(directory, join(directory, 'missing.txt'), {
      platform: 'darwin',
      arch: 'arm64'
    })

    expect(status.ok).toBe(false)
    expect(status.state).toBe('missing')
    expect(status.message).toContain('requirements file is missing')
  })

  it('marks dependencies missing until installation is verified', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory)
    const requirementsPath = join(directory, 'requirements.txt')
    await writeFile(requirementsPath, 'demo-package==1.2.3\n', 'utf8')

    const status = await checkPythonDependencies(directory, requirementsPath, {
      platform: 'darwin',
      arch: 'arm64',
      runner: async (_executable, args) => {
        if (args[0] === '--version') {
          return { stdout: `Python ${PYTHON_VERSION}`, stderr: '' }
        }
        if (args[0] === '-c') {
          return {
            stdout: JSON.stringify({
              missing: ['demo-package==1.2.3'],
              mismatches: [],
              invalid: []
            }),
            stderr: ''
          }
        }
        return { stdout: 'No broken requirements found.', stderr: '' }
      }
    })

    expect(status.ok).toBe(false)
    expect(status.state).toBe('missing')
  })
})

describe('Python dependency installation', () => {
  it('installs requirements and writes a dependency marker', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory)
    const requirementsPath = join(directory, 'requirements.txt')
    await writeFile(requirementsPath, 'demo-package==1.2.3\n', 'utf8')
    let installed = false

    const status = await ensurePythonDependencies(directory, requirementsPath, {
      platform: 'darwin',
      arch: 'arm64',
      runner: async (_executable, args) => {
        if (args[0] === '--version') {
          return { stdout: `Python ${PYTHON_VERSION}`, stderr: '' }
        }
        if (args.includes('-m') && args.includes('pip') && args.includes('install')) {
          installed = true
          return { stdout: 'Successfully installed demo-package-1.2.3', stderr: '' }
        }
        if (args[0] === '-c') {
          return {
            stdout: JSON.stringify({
              missing: installed ? [] : ['demo-package==1.2.3'],
              mismatches: [],
              invalid: []
            }),
            stderr: ''
          }
        }
        if (args.includes('pip') && args.includes('check')) {
          return { stdout: 'No broken requirements found.', stderr: '' }
        }
        return { stdout: args.join(' '), stderr: '' }
      }
    })

    expect(installed).toBe(true)
    expect(status.ok).toBe(true)
    expect(status.repaired).toBe(true)
    expect(status.requirementsHash).toBeTruthy()
  })

  it('does not reinstall healthy dependencies', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory)
    const requirementsPath = join(directory, 'requirements.txt')
    await writeFile(requirementsPath, 'demo-package==1.2.3\n', 'utf8')
    let installCalls = 0

    await ensurePythonDependencies(directory, requirementsPath, {
      platform: 'darwin',
      arch: 'arm64',
      runner: async (_executable, args) => {
        if (args[0] === '--version') {
          return { stdout: `Python ${PYTHON_VERSION}`, stderr: '' }
        }
        if (args.includes('pip') && args.includes('install')) {
          installCalls += 1
        }
        if (args[0] === '-c') {
          return {
            stdout: JSON.stringify({ missing: [], mismatches: [], invalid: [] }),
            stderr: ''
          }
        }
        return { stdout: 'No broken requirements found.', stderr: '' }
      }
    })

    installCalls = 0
    await ensurePythonDependencies(directory, requirementsPath, {
      platform: 'darwin',
      arch: 'arm64',
      runner: async (_executable, args) => {
        if (args[0] === '--version') {
          return { stdout: `Python ${PYTHON_VERSION}`, stderr: '' }
        }
        if (args.includes('pip') && args.includes('install')) {
          installCalls += 1
        }
        if (args[0] === '-c') {
          return {
            stdout: JSON.stringify({ missing: [], mismatches: [], invalid: [] }),
            stderr: ''
          }
        }
        return { stdout: 'No broken requirements found.', stderr: '' }
      }
    })

    expect(installCalls).toBe(0)
  })

  it('runs main.py after ensuring dependencies', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory)
    const pythonDirectory = join(directory, 'python')
    await mkdir(pythonDirectory, { recursive: true })
    await writeFile(join(pythonDirectory, 'requirements.txt'), 'demo-package==1.2.3\n', 'utf8')
    await writeFile(join(pythonDirectory, 'main.py'), 'print("ocr1 python process")\n', 'utf8')
    let mainRun = false

    const result = await runPythonEntry(directory, pythonDirectory, ['ocr1'], {
      platform: 'darwin',
      arch: 'arm64',
      runner: async (_executable, args) => {
        if (args[0] === '--version') {
          return { stdout: `Python ${PYTHON_VERSION}`, stderr: '' }
        }
        if (args.includes('pip') && args.includes('install')) {
          return { stdout: 'Successfully installed demo-package-1.2.3', stderr: '' }
        }
        if (args[0] === '-c') {
          return {
            stdout: JSON.stringify({ missing: [], mismatches: [], invalid: [] }),
            stderr: ''
          }
        }
        if (args.includes('pip') && args.includes('check')) {
          return { stdout: 'No broken requirements found.', stderr: '' }
        }
        if (args[0] === join(pythonDirectory, 'main.py')) {
          mainRun = true
          return { stdout: 'ocr1 python process ocr1', stderr: '' }
        }
        return { stdout: args.join(' '), stderr: '' }
      }
    })

    expect(mainRun).toBe(true)
    expect(result.stdout).toContain('ocr1 python process')
  })

  it('creates a dependency marker beside the Python environment', async () => {
    const directory = await makeTemporaryDirectory()
    await writeFakePython(directory)
    const requirementsPath = join(directory, 'requirements.txt')
    await writeFile(requirementsPath, 'demo-package==1.2.3\n', 'utf8')

    await ensurePythonDependencies(directory, requirementsPath, {
      platform: 'darwin',
      arch: 'arm64',
      runner: async (_executable, args) => {
        if (args[0] === '--version') {
          return { stdout: `Python ${PYTHON_VERSION}`, stderr: '' }
        }
        if (args.includes('pip') && args.includes('install')) {
          return { stdout: 'installed', stderr: '' }
        }
        if (args[0] === '-c') {
          return {
            stdout: JSON.stringify({ missing: [], mismatches: [], invalid: [] }),
            stderr: ''
          }
        }
        return { stdout: 'No broken requirements found.', stderr: '' }
      }
    })

    const marker = JSON.parse(
      await readFile(join(directory, PYTHON_DEPENDENCY_MARKER_FILE), 'utf8')
    )
    expect(marker.requirementsHash).toBeTruthy()
    expect(marker.pythonVersion).toBe(PYTHON_VERSION)
  })
})
