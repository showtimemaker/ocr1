import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  PYTHON_BUILD,
  PYTHON_VERSION,
  checkPythonEnvironment,
  ensurePythonEnvironment,
  runPythonCommand,
  runPythonEnvironment,
  type PythonCommandRunner,
  type PythonEnvironmentOptions,
  type PythonEnvironmentStatus
} from './environment'

export const PYTHON_DEPENDENCY_MARKER_FILE = '.python-dependencies.json'

export type PythonDependenciesState = 'ready' | 'missing' | 'invalid'

export interface PythonDependencyMarker {
  schemaVersion: 1
  pythonVersion: string
  build: string
  requirementsFile: string
  requirementsHash: string
  createdAt: string
}

export interface PythonDependencyCheckDetails {
  missing: string[]
  mismatches: string[]
  invalid: string[]
}

export interface PythonDependenciesStatus {
  ok: boolean
  exists: boolean
  healthy: boolean
  valid: boolean
  state: PythonDependenciesState
  rootDir: string
  requirementsPath: string
  requirementsHash?: string
  markerPath: string
  details: PythonDependencyCheckDetails
  python: PythonEnvironmentStatus
  message?: string
}

export interface PythonDependenciesEnsureResult extends PythonDependenciesStatus {
  repaired: boolean
}

export interface PythonDependenciesOptions extends PythonEnvironmentOptions {
  runner?: PythonCommandRunner
}

const REQUIREMENT_CHECK_SCRIPT = `
import json
import sys
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from pip._vendor.packaging.requirements import InvalidRequirement, Requirement

requirements_path = Path(sys.argv[1])
missing = []
mismatches = []
invalid = []

for raw_line in requirements_path.read_text(encoding="utf-8").splitlines():
    line = raw_line.strip()
    if not line or line.startswith("#"):
        continue
    if " #" in line:
        line = line.split(" #", 1)[0].strip()
    try:
        requirement = Requirement(line)
    except InvalidRequirement as error:
        invalid.append(f"{line}: {error}")
        continue
    if requirement.marker and not requirement.marker.evaluate():
        continue
    try:
        installed_version = version(requirement.name)
    except PackageNotFoundError:
        missing.append(str(requirement))
        continue
    if requirement.specifier and not requirement.specifier.contains(
        installed_version, prereleases=True
    ):
        mismatches.append(
            f"{requirement.name}=={installed_version} (expected {requirement.specifier})"
        )

print(json.dumps({
    "missing": missing,
    "mismatches": mismatches,
    "invalid": invalid,
}))
`

async function pathExists(path: string): Promise<boolean> {
  try {
    await readFile(path)
    return true
  } catch {
    return false
  }
}

async function getRequirementsHash(requirementsPath: string): Promise<string> {
  const contents = await readFile(requirementsPath)
  return createHash('sha256').update(contents).digest('hex')
}

async function readDependencyMarker(rootDir: string): Promise<PythonDependencyMarker | undefined> {
  try {
    const marker = JSON.parse(await readFile(join(rootDir, PYTHON_DEPENDENCY_MARKER_FILE), 'utf8'))
    return marker as PythonDependencyMarker
  } catch {
    return undefined
  }
}

function getEmptyDependencyDetails(): PythonDependencyCheckDetails {
  return {
    missing: [],
    mismatches: [],
    invalid: []
  }
}

async function checkInstalledRequirements(
  executable: string,
  requirementsPath: string,
  options: PythonDependenciesOptions
): Promise<PythonDependencyCheckDetails> {
  const runner = options.runner
  const result = await runPythonCommand(
    executable,
    ['-c', REQUIREMENT_CHECK_SCRIPT, requirementsPath],
    {
      cwd: options.cwd ?? dirname(requirementsPath),
      env: options.env,
      timeout: options.timeout ?? 30_000,
      runner
    }
  )
  const output = result.stdout.trim()
  if (!output) {
    throw new Error('Python dependency verification returned no result.')
  }
  const details = JSON.parse(output) as PythonDependencyCheckDetails
  return {
    missing: Array.isArray(details.missing) ? details.missing : [],
    mismatches: Array.isArray(details.mismatches) ? details.mismatches : [],
    invalid: Array.isArray(details.invalid) ? details.invalid : []
  }
}

async function checkPipDependencies(
  executable: string,
  options: PythonDependenciesOptions
): Promise<string | undefined> {
  const runner = options.runner
  try {
    const result = await runPythonCommand(executable, ['-m', 'pip', 'check'], {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout ?? 30_000,
      runner
    })
    return result.stderr.trim() || result.stdout.trim()
  } catch (error) {
    if (error instanceof Error) {
      return error.message
    }
    return String(error)
  }
}

export async function checkPythonDependencies(
  rootDir: string,
  requirementsPath: string,
  options: PythonDependenciesOptions = {}
): Promise<PythonDependenciesStatus> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const python = await checkPythonEnvironment(rootDir, {
    platform,
    arch,
    runner: options.runner,
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout
  })

  const markerPath = join(rootDir, PYTHON_DEPENDENCY_MARKER_FILE)
  const baseStatus: PythonDependenciesStatus = {
    ok: false,
    exists: await pathExists(requirementsPath),
    healthy: false,
    valid: false,
    state: 'missing',
    rootDir,
    requirementsPath,
    markerPath,
    details: getEmptyDependencyDetails(),
    python
  }

  if (!python.ok) {
    return {
      ...baseStatus,
      message: python.message ?? 'The standalone Python environment is not ready.'
    }
  }

  if (!baseStatus.exists) {
    return {
      ...baseStatus,
      state: 'missing',
      message: `Python requirements file is missing: ${requirementsPath}`
    }
  }

  let requirementsHash: string
  try {
    requirementsHash = await getRequirementsHash(requirementsPath)
  } catch (error) {
    return {
      ...baseStatus,
      state: 'invalid',
      message: `Could not read Python requirements: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  const marker = await readDependencyMarker(rootDir)
  if (!marker) {
    return {
      ...baseStatus,
      requirementsHash,
      state: 'missing',
      message: 'Python dependencies have not been installed.'
    }
  }

  if (
    marker.schemaVersion !== 1 ||
    marker.pythonVersion !== PYTHON_VERSION ||
    marker.build !== PYTHON_BUILD ||
    marker.requirementsHash !== requirementsHash
  ) {
    return {
      ...baseStatus,
      requirementsHash,
      state: 'invalid',
      details: getEmptyDependencyDetails(),
      message: 'The installed Python dependencies do not match the current requirements or build.'
    }
  }

  if (!python.executable) {
    return {
      ...baseStatus,
      requirementsHash,
      state: 'invalid',
      message: 'The standalone Python executable is unavailable.'
    }
  }

  let details: PythonDependencyCheckDetails
  try {
    details = await checkInstalledRequirements(python.executable, requirementsPath, options)
  } catch (error) {
    return {
      ...baseStatus,
      requirementsHash,
      state: 'invalid',
      message: `Could not verify installed Python packages: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  const pipCheckMessage = await checkPipDependencies(python.executable, options)
  const pipCheckFailed =
    pipCheckMessage &&
    /No broken requirements found/i.test(pipCheckMessage) === false &&
    pipCheckMessage.trim().length > 0

  if (
    details.missing.length > 0 ||
    details.mismatches.length > 0 ||
    details.invalid.length > 0 ||
    pipCheckFailed
  ) {
    return {
      ...baseStatus,
      requirementsHash,
      healthy: false,
      valid: false,
      state: 'invalid',
      details,
      message:
        pipCheckFailed && pipCheckMessage
          ? `Python pip check failed: ${pipCheckMessage}`
          : [
              details.missing.length > 0
                ? `Missing packages: ${details.missing.join(', ')}`
                : undefined,
              details.mismatches.length > 0
                ? `Version mismatches: ${details.mismatches.join(', ')}`
                : undefined,
              details.invalid.length > 0
                ? `Invalid requirements: ${details.invalid.join(', ')}`
                : undefined
            ]
              .filter(Boolean)
              .join('; ')
    }
  }

  return {
    ...baseStatus,
    requirementsHash,
    ok: true,
    exists: true,
    healthy: true,
    valid: true,
    state: 'ready',
    details,
    message: 'Python dependencies are installed and ready.'
  }
}

async function writeDependencyMarker(
  rootDir: string,
  requirementsPath: string,
  requirementsHash: string
): Promise<void> {
  const marker: PythonDependencyMarker = {
    schemaVersion: 1,
    pythonVersion: PYTHON_VERSION,
    build: PYTHON_BUILD,
    requirementsFile: basename(requirementsPath),
    requirementsHash,
    createdAt: new Date().toISOString()
  }
  await writeFile(
    join(rootDir, PYTHON_DEPENDENCY_MARKER_FILE),
    JSON.stringify(marker, null, 2),
    'utf8'
  )
}

export async function ensurePythonDependencies(
  rootDir: string,
  requirementsPath: string,
  options: PythonDependenciesOptions = {}
): Promise<PythonDependenciesEnsureResult> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const python = await ensurePythonEnvironment(rootDir, {
    ...options,
    platform,
    arch
  })

  if (!python.ok || !python.executable) {
    const status = await checkPythonDependencies(rootDir, requirementsPath, options)
    return {
      ...status,
      repaired: false
    }
  }

  const current = await checkPythonDependencies(rootDir, requirementsPath, {
    ...options,
    platform,
    arch
  })

  if (current.ok && !options.force) {
    return {
      ...current,
      repaired: false
    }
  }

  options.onProgress?.({
    phase: 'installing',
    message: `Installing Python dependencies from ${basename(requirementsPath)}...`
  })

  await runPythonCommand(
    python.executable,
    [
      '-m',
      'pip',
      'install',
      '--disable-pip-version-check',
      '--no-input',
      '--upgrade-strategy',
      'only-if-needed',
      '--requirement',
      requirementsPath
    ],
    {
      cwd: options.cwd ?? dirname(requirementsPath),
      env: options.env,
      timeout: options.timeout ?? 20 * 60_000,
      runner: options.runner
    }
  )

  const requirementsHash = await getRequirementsHash(requirementsPath)
  await writeDependencyMarker(rootDir, requirementsPath, requirementsHash)

  options.onProgress?.({
    phase: 'verifying',
    message: 'Verifying Python dependencies...'
  })

  const verified = await checkPythonDependencies(rootDir, requirementsPath, {
    ...options,
    platform,
    arch
  })
  if (!verified.ok) {
    throw new Error(verified.message ?? 'Python dependencies failed verification.')
  }

  return {
    ...verified,
    repaired: true
  }
}

export async function runPythonEntry(
  rootDir: string,
  pythonDirectory: string,
  args: string[] = [],
  options: PythonDependenciesOptions = {}
): Promise<{ status: PythonDependenciesEnsureResult; stdout: string; stderr: string }> {
  const requirementsPath = join(pythonDirectory, 'requirements.txt')
  const status = await ensurePythonDependencies(rootDir, requirementsPath, options)
  if (!status.ok) {
    throw new Error(status.message ?? 'Python dependencies are not ready.')
  }

  options.onProgress?.({
    phase: 'running',
    message: 'Starting resources/python/main.py...'
  })

  const result = await runPythonEnvironment(rootDir, [join(pythonDirectory, 'main.py'), ...args], {
    ...options,
    cwd: pythonDirectory,
    timeout: options.timeout ?? 15_000
  })
  return {
    status,
    stdout: result.stdout,
    stderr: result.stderr
  }
}

export async function removePythonDependencies(rootDir: string): Promise<void> {
  const markerPath = join(rootDir, PYTHON_DEPENDENCY_MARKER_FILE)
  await rm(markerPath, { force: true })
}

export const PYTHON_DEPENDENCY_MARKER = PYTHON_DEPENDENCY_MARKER_FILE
