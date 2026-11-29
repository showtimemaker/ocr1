import { execFile } from 'node:child_process'
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import * as tar from 'tar'

export const PYTHON_VERSION = '3.15.2'
export const PYTHON_BUILD = '20261124'
export const PYTHON_BUILD_STANDALONE_TAG = '20261124'
export const PYTHON_ENVIRONMENT_NAME = `cpython-${PYTHON_VERSION}+${PYTHON_BUILD}`
export const PYTHON_BUILD_STANDALONE_BASE_URL =
  'https://github.com/astral-sh/python-build-standalone/releases/download'
export const PYTHON_MARKER_FILE = '.python-environment.json'

export type PythonEnvironmentState = 'ready' | 'missing' | 'invalid' | 'unsupported'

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
  version?: string
  expectedVersion: string
  platform: NodeJS.Platform
  arch: string
  assetName?: string
  assetUrl?: string
  message?: string
}

export interface PythonEnvironmentEnsureResult extends PythonEnvironmentStatus {
  repaired: boolean
}

export interface PythonEnvironmentProgress {
  phase: 'checking' | 'downloading' | 'extracting' | 'verifying' | 'installing' | 'running'
  message: string
  percent?: number
}

export interface PythonEnvironmentMarker {
  schemaVersion: 1
  pythonVersion: string
  build: string
  platform: NodeJS.Platform
  arch: string
  assetName: string
  createdAt: string
}

export type PythonArchiveDownloader = (url: string, destination: string) => Promise<void>

export interface PythonEnvironmentOptions {
  platform?: NodeJS.Platform
  arch?: string
  force?: boolean
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeout?: number
  runner?: PythonCommandRunner
  downloadArchive?: PythonArchiveDownloader
  onProgress?: (progress: PythonEnvironmentProgress) => void
}

export class UnsupportedPythonPlatformError extends Error {
  constructor(
    public readonly platform: NodeJS.Platform,
    public readonly arch: string
  ) {
    super(`Unsupported Python build platform: ${platform}/${arch}`)
    this.name = 'UnsupportedPythonPlatformError'
  }
}

const ensureOperations = new Map<string, Promise<PythonEnvironmentEnsureResult>>()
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

export async function runPythonCommand(
  executable: string,
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeout?: number
    runner?: PythonCommandRunner
  } = {}
): Promise<PythonCommandResult> {
  const runner = options.runner ?? defaultPythonRunner
  return runner(executable, args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout
  })
}

export function getStandaloneAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  let platformTarget: string

  if (platform === 'darwin') {
    if (arch !== 'arm64' && arch !== 'x64') {
      throw new UnsupportedPythonPlatformError(platform, arch)
    }
    platformTarget = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`
  } else if (platform === 'linux') {
    if (arch !== 'arm64' && arch !== 'x64') {
      throw new UnsupportedPythonPlatformError(platform, arch)
    }
    platformTarget = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-gnu`
  } else if (platform === 'win32') {
    if (arch === 'ia32') {
      platformTarget = 'i686-pc-windows-msvc'
    } else if (arch === 'x64') {
      platformTarget = 'x86_64-pc-windows-msvc'
    } else if (arch === 'arm64') {
      platformTarget = 'aarch64-pc-windows-msvc'
    } else {
      throw new UnsupportedPythonPlatformError(platform, arch)
    }
  } else {
    throw new UnsupportedPythonPlatformError(platform, arch)
  }

  return `cpython-${PYTHON_VERSION}+${PYTHON_BUILD}-${platformTarget}-install_only.tar.gz`
}

export function getPythonDownloadUrl(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): { assetName: string; assetUrl: string } {
  const assetName = getStandaloneAssetName(platform, arch)
  return {
    assetName,
    assetUrl: `${PYTHON_BUILD_STANDALONE_BASE_URL}/${PYTHON_BUILD_STANDALONE_TAG}/${assetName}`
  }
}

export function getPythonExecutablePath(
  rootDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    return join(rootDir, 'python.exe')
  }
  return join(rootDir, 'bin', 'python3')
}

export async function findPythonExecutable(
  rootDir: string,
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  const candidates =
    platform === 'win32'
      ? [
          join(rootDir, 'python.exe'),
          join(rootDir, 'python', 'python.exe'),
          join(rootDir, 'Scripts', 'python.exe'),
          join(rootDir, 'python', 'Scripts', 'python.exe')
        ]
      : [
          join(rootDir, 'bin', 'python3'),
          join(rootDir, 'bin', 'python'),
          join(rootDir, 'bin', 'python3.15'),
          join(rootDir, 'python', 'bin', 'python3'),
          join(rootDir, 'python', 'bin', 'python'),
          join(rootDir, 'python', 'bin', 'python3.15')
        ]

  for (const candidate of candidates) {
    try {
      const fileStat = await stat(candidate)
      if (fileStat.isFile()) {
        return candidate
      }
    } catch {
      // Continue checking the remaining known layouts.
    }
  }

  return undefined
}

function parsePythonVersion(stdout: string, stderr: string): string | undefined {
  const output = `${stdout}\n${stderr}`
  const match = output.match(/(?:Python\s*)?(\d+\.\d+\.\d+(?:[^\s]*)?)\s*(?:$|\r?\n)/im)
  return match?.[1]?.trim()
}

async function readMarker(rootDir: string): Promise<PythonEnvironmentMarker | undefined> {
  try {
    const marker = JSON.parse(await readFile(join(rootDir, PYTHON_MARKER_FILE), 'utf8'))
    return marker as PythonEnvironmentMarker
  } catch {
    return undefined
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function checkPythonEnvironment(
  rootDir: string,
  options: Omit<PythonEnvironmentOptions, 'force' | 'downloadArchive' | 'onProgress'> = {}
): Promise<PythonEnvironmentStatus> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const runner = options.runner ?? defaultPythonRunner
  let assetName: string | undefined
  let assetUrl: string | undefined

  try {
    const asset = getPythonDownloadUrl(platform, arch)
    assetName = asset.assetName
    assetUrl = asset.assetUrl
  } catch {
    // The status still needs to describe unsupported platforms.
  }

  const baseStatus: PythonEnvironmentStatus = {
    ok: false,
    exists: await pathExists(rootDir),
    healthy: false,
    valid: false,
    state: 'missing',
    rootDir,
    expectedVersion: PYTHON_VERSION,
    platform,
    arch,
    assetName,
    assetUrl
  }

  if (!assetName) {
    return {
      ...baseStatus,
      state: 'unsupported',
      message: `Unsupported Python build platform: ${platform}/${arch}`
    }
  }

  if (!baseStatus.exists) {
    return {
      ...baseStatus,
      message: 'Standalone Python environment is missing.'
    }
  }

  const executable = await findPythonExecutable(rootDir, platform)
  if (!executable) {
    return {
      ...baseStatus,
      state: 'missing',
      message: 'Standalone Python executable is missing.'
    }
  }

  let version: string | undefined
  try {
    const result = await runner(executable, ['--version'])
    version = parsePythonVersion(result.stdout, result.stderr)
  } catch (error) {
    return {
      ...baseStatus,
      executable,
      state: 'invalid',
      message: `Standalone Python executable could not be started: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  if (!version || version !== PYTHON_VERSION) {
    return {
      ...baseStatus,
      executable,
      version,
      state: 'invalid',
      message: `Expected Python ${PYTHON_VERSION}, but found ${version ?? 'an unknown version'}.`
    }
  }

  const marker = await readMarker(rootDir)
  if (marker && (marker.pythonVersion !== PYTHON_VERSION || marker.build !== PYTHON_BUILD)) {
    return {
      ...baseStatus,
      executable,
      version,
      state: 'invalid',
      message: 'The standalone Python environment marker does not match the required build.'
    }
  }

  return {
    ...baseStatus,
    ok: true,
    healthy: true,
    valid: true,
    state: 'ready',
    executable,
    version,
    message: `Python ${PYTHON_VERSION} build ${PYTHON_BUILD} is ready.`
  }
}

export async function downloadPythonArchive(url: string, destination: string): Promise<void> {
  const fetchImpl = globalThis.fetch
  if (!fetchImpl) {
    throw new Error('This runtime does not provide fetch for downloading Python.')
  }

  const response = await fetchImpl(url)
  if (!response.ok) {
    throw new Error(`Python download failed (${response.status} ${response.statusText})`)
  }

  await writeFile(destination, Buffer.from(await response.arrayBuffer()))
}

async function getExtractedRoot(extractDir: string, platform: NodeJS.Platform): Promise<string> {
  const candidates = [join(extractDir, 'python'), extractDir]
  for (const candidate of candidates) {
    if ((await findPythonExecutable(candidate, platform)) !== undefined) {
      return candidate
    }
  }
  throw new Error('Downloaded archive did not contain a recognizable Python installation.')
}

async function replaceEnvironment(
  rootDir: string,
  extractedDir: string,
  stagingDir: string,
  marker: PythonEnvironmentMarker
): Promise<void> {
  const parentDir = dirname(rootDir)
  await mkdir(parentDir, { recursive: true })

  const oldDir = join(parentDir, `.${PYTHON_ENVIRONMENT_NAME}.old-${process.pid}-${Date.now()}`)
  let oldDirMoved = false

  try {
    if (await pathExists(rootDir)) {
      await rename(rootDir, oldDir)
      oldDirMoved = true
    }

    await rename(extractedDir, rootDir)
  } catch (error) {
    if (oldDirMoved) {
      await rm(rootDir, { recursive: true, force: true })
      await rename(oldDir, rootDir)
    }
    throw error
  }

  if (oldDirMoved) {
    await rm(oldDir, { recursive: true, force: true })
  }

  await writeFile(join(rootDir, PYTHON_MARKER_FILE), JSON.stringify(marker, null, 2), 'utf8')
  await rm(stagingDir, { recursive: true, force: true })
}

async function downloadAndCreatePythonEnvironment(
  rootDir: string,
  options: PythonEnvironmentOptions
): Promise<PythonEnvironmentStatus> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const downloadArchive = options.downloadArchive ?? downloadPythonArchive
  const runner = options.runner ?? defaultPythonRunner
  const onProgress = options.onProgress
  const { assetName, assetUrl } = getPythonDownloadUrl(platform, arch)
  const parentDir = dirname(rootDir)

  await mkdir(parentDir, { recursive: true })
  const stagingDir = await mkdtemp(join(parentDir, '.cpython-download-'))
  const archivePath = join(stagingDir, assetName)
  const extractDir = join(stagingDir, 'extract')

  try {
    onProgress?.({
      phase: 'downloading',
      message: `Downloading ${PYTHON_ENVIRONMENT_NAME}...`
    })
    await downloadArchive(assetUrl, archivePath)

    const archiveStat = await stat(archivePath)
    if (!archiveStat.isFile() || archiveStat.size === 0) {
      throw new Error('The downloaded Python archive is empty.')
    }

    await mkdir(extractDir, { recursive: true })
    onProgress?.({
      phase: 'extracting',
      message: 'Extracting the standalone Python environment...'
    })
    await tar.x({
      cwd: extractDir,
      file: archivePath,
      gzip: true
    })

    const extractedRoot = await getExtractedRoot(extractDir, platform)
    const executable = await findPythonExecutable(extractedRoot, platform)
    if (!executable) {
      throw new Error('The extracted Python environment has no executable.')
    }
    if (platform !== 'win32') {
      await chmod(executable, 0o755)
    }

    const marker: PythonEnvironmentMarker = {
      schemaVersion: 1,
      pythonVersion: PYTHON_VERSION,
      build: PYTHON_BUILD,
      platform,
      arch,
      assetName,
      createdAt: new Date().toISOString()
    }

    await replaceEnvironment(rootDir, extractedRoot, stagingDir, marker)

    onProgress?.({
      phase: 'verifying',
      message: 'Verifying the standalone Python environment...'
    })
    const status = await checkPythonEnvironment(rootDir, { platform, arch, runner })
    if (!status.ok) {
      throw new Error(status.message ?? 'The newly created Python environment failed verification.')
    }

    return status
  } finally {
    await rm(stagingDir, { recursive: true, force: true })
  }
}

export async function ensurePythonEnvironment(
  rootDir: string,
  options: PythonEnvironmentOptions = {}
): Promise<PythonEnvironmentEnsureResult> {
  const key = `${rootDir}\0${options.platform ?? process.platform}\0${options.arch ?? process.arch}`
  const existing = ensureOperations.get(key)
  if (existing) {
    return existing
  }

  const operation = (async () => {
    const platform = options.platform ?? process.platform
    const arch = options.arch ?? process.arch
    options.onProgress?.({
      phase: 'checking',
      message: 'Checking the standalone Python environment...'
    })

    const current = await checkPythonEnvironment(rootDir, {
      platform,
      arch,
      runner: options.runner
    })

    if (current.ok && !options.force) {
      return { ...current, repaired: false }
    }

    const status = await downloadAndCreatePythonEnvironment(rootDir, {
      ...options,
      platform,
      arch
    })
    return { ...status, repaired: true }
  })()

  ensureOperations.set(key, operation)
  try {
    return await operation
  } finally {
    ensureOperations.delete(key)
  }
}

export async function removePythonEnvironment(rootDir: string): Promise<void> {
  await rm(rootDir, { recursive: true, force: true })
}

export async function runPythonEnvironment(
  rootDir: string,
  args: string[],
  options: PythonEnvironmentOptions = {}
): Promise<PythonCommandResult & { status: PythonEnvironmentEnsureResult }> {
  const status = await ensurePythonEnvironment(rootDir, options)
  if (!status.executable) {
    throw new Error(status.message ?? 'Python executable is unavailable.')
  }

  const runner = options.runner ?? defaultPythonRunner
  const result = await runner(status.executable, args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout
  })
  return { ...result, status }
}

export const checkPython = checkPythonEnvironment
export const ensurePython = ensurePythonEnvironment
export const createPythonEnvironment = ensurePythonEnvironment
