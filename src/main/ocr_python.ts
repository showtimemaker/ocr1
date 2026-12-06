import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { promisify } from 'node:util'

export type PythonEnvironmentState = 'ready' | 'missing' | 'invalid'

export interface PythonCommandResult {
  stdout: string
  stderr: string
}

export type PythonCommandRunner = (
  executable: string,
  args: string[],
  options?: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeout?: number
  }
) => Promise<PythonCommandResult>

export interface PythonEnvironmentStatus {
  ok: boolean
  exists: boolean
  healthy: boolean
  valid: boolean
  state: PythonEnvironmentState
  rootDir: string
  executable?: string
  message?: string
}

export interface PythonEnvironmentOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeout?: number
  runner?: PythonCommandRunner
}

const execFileAsync = promisify(execFile)

function defaultPythonRunner(
  executable: string,
  args: string[],
  options?: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeout?: number
  }
): Promise<PythonCommandResult> {
  return execFileAsync(executable, args, {
    cwd: options?.cwd,
    env: options?.env,
    encoding: 'utf8',
    timeout: options?.timeout ?? 15_000,
    maxBuffer: 20 * 1024 * 1024
  }).then((result) => ({
    stdout: String(result.stdout),
    stderr: String(result.stderr)
  }))
}

export async function checkPythonEnvironment(
  executablePath: string,
  _options: PythonEnvironmentOptions = {}
): Promise<PythonEnvironmentStatus> {
  try {
    const fileStat = await stat(executablePath)
    if (!fileStat.isFile()) {
      return {
        ok: false,
        exists: true,
        healthy: false,
        valid: false,
        state: 'invalid',
        rootDir: executablePath,
        message: 'The bundled OCR executable is not a file.'
      }
    }

    return {
      ok: true,
      exists: true,
      healthy: true,
      valid: true,
      state: 'ready',
      rootDir: executablePath,
      executable: executablePath,
      message: 'The bundled OCR executable is ready.'
    }
  } catch {
    return {
      ok: false,
      exists: false,
      healthy: false,
      valid: false,
      state: 'missing',
      rootDir: executablePath,
      message: 'The bundled OCR executable is missing.'
    }
  }
}

export async function runPythonEnvironment(
  executablePath: string,
  args: string[],
  options: PythonEnvironmentOptions = {}
): Promise<PythonCommandResult & { status: PythonEnvironmentStatus }> {
  const status = await checkPythonEnvironment(executablePath)
  if (!status.ok || !status.executable) {
    throw new Error(status.message ?? 'The bundled OCR executable is unavailable.')
  }

  const runner = options.runner ?? defaultPythonRunner
  const result = await runner(status.executable, args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout
  })
  return { ...result, status }
}
