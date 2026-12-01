import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import catalogJson from './models.json'

export const MODEL_MARKER_FILE = '.model.json'
export const MODELS_DIR_NAME = 'models'
export const HF_API_BASE_URL = 'https://huggingface.co/api/models'
export const HF_RESOLVE_BASE_URL = 'https://huggingface.co'

export interface ModelQuantization {
  id: string
  label: string
  repo: string
}

export interface SupportedModel {
  name: string
  description: string
  license: string
  quantizations: ModelQuantization[]
}

interface CatalogFile {
  models?: unknown
}

function loadSupportedModels(): SupportedModel[] {
  const catalog = catalogJson as CatalogFile
  if (!catalog || !Array.isArray(catalog.models) || catalog.models.length === 0) {
    throw new Error('Invalid models catalog: "models" must be a non-empty array.')
  }

  const seenNames = new Set<string>()
  const seenRepos = new Set<string>()

  return catalog.models.map((entry, index) => {
    const raw = entry as Partial<SupportedModel> | undefined
    if (
      !raw ||
      typeof raw.name !== 'string' ||
      raw.name.trim() === '' ||
      typeof raw.description !== 'string' ||
      typeof raw.license !== 'string' ||
      !Array.isArray(raw.quantizations) ||
      raw.quantizations.length === 0
    ) {
      throw new Error(
        `Invalid models catalog: entry ${index} is missing name, description, license or quantizations.`
      )
    }
    const name = raw.name.trim()
    if (seenNames.has(name)) {
      throw new Error(`Invalid models catalog: duplicate model "${name}".`)
    }
    seenNames.add(name)

    const seenQuantizationIds = new Set<string>()
    const quantizations = raw.quantizations.map((quantization, quantIndex) => {
      const rawQuant = quantization as Partial<ModelQuantization> | undefined
      if (
        !rawQuant ||
        typeof rawQuant.id !== 'string' ||
        rawQuant.id.trim() === '' ||
        typeof rawQuant.label !== 'string' ||
        typeof rawQuant.repo !== 'string'
      ) {
        throw new Error(
          `Invalid models catalog: model "${name}" quantization ${quantIndex} is missing id, label or repo.`
        )
      }
      const id = rawQuant.id.trim()
      if (seenQuantizationIds.has(id)) {
        throw new Error(
          `Invalid models catalog: duplicate quantization "${id}" in model "${name}".`
        )
      }
      seenQuantizationIds.add(id)
      const repo = validateModelId(rawQuant.repo)
      if (seenRepos.has(repo)) {
        throw new Error(`Invalid models catalog: duplicate repo "${repo}".`)
      }
      seenRepos.add(repo)
      return { id, label: rawQuant.label.trim(), repo }
    })

    return {
      name,
      description: raw.description.trim(),
      license: raw.license.trim(),
      quantizations
    }
  })
}

export const SUPPORTED_MODELS: SupportedModel[] = loadSupportedModels()

export interface ModelFileInfo {
  path: string
  size?: number
}

export interface ModelInfo {
  revision: string
  files: ModelFileInfo[]
}

export type ModelProgressPhase = 'listing' | 'downloading' | 'verifying'

export interface ModelProgress {
  phase: ModelProgressPhase
  message: string
  percent?: number
}

export interface ModelDetails {
  missing: string[]
  mismatches: string[]
}

export type ModelState = 'ready' | 'missing' | 'invalid'

export interface ModelStatus {
  ok: boolean
  exists: boolean
  healthy: boolean
  valid: boolean
  state: ModelState
  modelId: string
  rootDir: string
  revision?: string
  files: number
  totalBytes?: number
  details: ModelDetails
  message?: string
}

export interface ModelEnsureResult extends ModelStatus {
  repaired: boolean
}

export interface ModelOptions {
  fetchImpl?: typeof fetch
  revision?: string
  force?: boolean
  timeout?: number
  onProgress?: (progress: ModelProgress) => void
}

interface ModelMarker {
  schemaVersion: 1
  modelId: string
  revision: string
  files: { path: string; size: number }[]
  createdAt: string
}

// Files that are not required to run the model. Demo assets and repo metadata
// are skipped so the download stays focused on the weights and code.
const SKIPPED_FILES = new Set(['.gitattributes', '.DS_Store'])

const inFlightOperations = new Map<string, Promise<ModelEnsureResult>>()

export function getSupportedModels(): SupportedModel[] {
  return SUPPORTED_MODELS.map((model) => ({
    ...model,
    quantizations: model.quantizations.map((quantization) => ({ ...quantization }))
  }))
}

export function validateModelId(modelId: unknown): string {
  if (typeof modelId !== 'string') {
    throw new Error('Model id must be a string.')
  }
  const trimmed = modelId.trim()
  const segments = trimmed.split('/')
  if (segments.length !== 2) {
    throw new Error(`Invalid model id "${modelId}": expected "<owner>/<name>".`)
  }
  for (const segment of segments) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment)) {
      throw new Error(`Invalid model id "${modelId}": invalid segment "${segment}".`)
    }
    if (segment === '.' || segment === '..') {
      throw new Error(`Invalid model id "${modelId}": path traversal is not allowed.`)
    }
  }
  return trimmed
}

export function getModelRoot(modelsRoot: string, modelId: string): string {
  return join(modelsRoot, ...validateModelId(modelId).split('/'))
}

export function getModelFileUrl(modelId: string, revision: string, filePath: string): string {
  return `${HF_RESOLVE_BASE_URL}/${validateModelId(modelId)}/resolve/${revision}/${filePath}`
}

function isSkippableFile(filePath: string): boolean {
  if (SKIPPED_FILES.has(filePath)) {
    return true
  }
  return filePath === 'assets' || filePath.startsWith('assets/')
}

async function fetchJson(fetchImpl: typeof fetch, url: string, timeout: number): Promise<unknown> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout)
    })
  } catch (error) {
    throw new Error(
      `Could not reach Hugging Face (${url}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
  if (!response.ok) {
    throw new Error(
      `Hugging Face request failed (${response.status} ${response.statusText}): ${url}`
    )
  }
  try {
    return await response.json()
  } catch (error) {
    throw new Error(
      `Hugging Face returned invalid JSON for ${url}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
}

interface HfTreeEntry {
  type?: string
  path?: string
  size?: number
}

export async function listModelFiles(
  modelId: string,
  options: ModelOptions = {}
): Promise<ModelInfo> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeout = options.timeout ?? 30_000
  const id = validateModelId(modelId)

  const modelJson = (await fetchJson(fetchImpl, `${HF_API_BASE_URL}/${id}`, timeout)) as {
    sha?: string
  }
  const revision = options.revision ?? modelJson.sha
  if (!revision) {
    throw new Error(`Could not determine the revision of model "${id}".`)
  }

  const treeJson = (await fetchJson(
    fetchImpl,
    `${HF_API_BASE_URL}/${id}/tree/${revision}?recursive=true`,
    timeout
  )) as HfTreeEntry[]
  if (!Array.isArray(treeJson)) {
    throw new Error(`Hugging Face returned an unexpected file list for model "${id}".`)
  }

  const files = treeJson
    .filter(
      (entry): entry is HfTreeEntry & { path: string } =>
        typeof entry?.path === 'string' && entry.type === 'file' && !isSkippableFile(entry.path)
    )
    .map((entry) => ({
      path: entry.path,
      size: typeof entry.size === 'number' && entry.size >= 0 ? entry.size : undefined
    }))
    .sort((a, b) => a.path.localeCompare(b.path))

  if (files.length === 0) {
    throw new Error(`Model "${id}" does not contain any downloadable files.`)
  }

  return { revision, files }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

interface LocalModelFile {
  path: string
  size: number
}

async function scanLocalModelFiles(rootDir: string): Promise<LocalModelFile[]> {
  const files: LocalModelFile[] = []
  const ignoredDirectories = new Set(['.git', '.hfd', 'assets', '__pycache__'])

  async function scanDirectory(directory: string): Promise<void> {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) {
          await scanDirectory(join(directory, entry.name))
        }
        continue
      }
      if (!entry.isFile()) {
        continue
      }
      if (
        entry.name === '.DS_Store' ||
        entry.name === '.gitattributes' ||
        entry.name === MODEL_MARKER_FILE
      ) {
        continue
      }

      const filePath = join(directory, entry.name)
      try {
        const fileStat = await stat(filePath)
        if (!fileStat.isFile()) {
          continue
        }
        const relativePath = relative(rootDir, filePath).split('\\').join('/')
        files.push({ path: relativePath, size: fileStat.size })
      } catch {
        // Ignore files that disappear while the directory is being scanned.
      }
    }
  }

  await scanDirectory(rootDir)
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

async function readExternalModelRevision(rootDir: string): Promise<string | undefined> {
  try {
    const metadata = JSON.parse(
      await readFile(join(rootDir, '.hfd', 'repo_metadata.json'), 'utf8')
    ) as { sha?: unknown }
    if (typeof metadata.sha === 'string' && /^[A-Za-z0-9._-]+$/.test(metadata.sha)) {
      return metadata.sha
    }
  } catch {
    // Metadata from an external Hugging Face download is optional.
  }

  try {
    const repoInfo = await readFile(join(rootDir, '.hfd', 'repo_info'), 'utf8')
    const revision = repoInfo
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^[0-9A-Fa-f]{7,64}$/.test(line))
    if (revision) {
      return revision
    }
  } catch {
    // Metadata from an external Hugging Face download is optional.
  }

  return undefined
}

async function readModelMarker(rootDir: string): Promise<ModelMarker | undefined> {
  try {
    const marker = JSON.parse(await readFile(join(rootDir, MODEL_MARKER_FILE), 'utf8'))
    if (
      typeof marker !== 'object' ||
      marker === null ||
      marker.schemaVersion !== 1 ||
      typeof marker.modelId !== 'string' ||
      !Array.isArray(marker.files)
    ) {
      return undefined
    }
    return marker as ModelMarker
  } catch {
    return undefined
  }
}

async function getMarkerFiles(
  rootDir: string,
  marker: ModelMarker
): Promise<{
  missing: string[]
  mismatches: string[]
  totalBytes: number
}> {
  const missing: string[] = []
  const mismatches: string[] = []
  let totalBytes = 0

  for (const file of marker.files) {
    const filePath = join(rootDir, ...file.path.split('/'))
    try {
      const fileStat = await stat(filePath)
      if (!fileStat.isFile()) {
        missing.push(file.path)
        continue
      }
      if (typeof file.size === 'number' && file.size >= 0 && fileStat.size !== file.size) {
        mismatches.push(`${file.path} (expected ${file.size} bytes, found ${fileStat.size})`)
      }
      totalBytes += fileStat.size
    } catch {
      missing.push(file.path)
    }
  }

  return { missing, mismatches, totalBytes }
}

export async function checkModel(modelsRoot: string, modelId: string): Promise<ModelStatus> {
  const id = validateModelId(modelId)
  const rootDir = getModelRoot(modelsRoot, id)
  const exists = await pathExists(rootDir)

  const baseStatus: ModelStatus = {
    ok: false,
    exists,
    healthy: false,
    valid: false,
    state: 'missing',
    modelId: id,
    rootDir,
    files: 0,
    details: { missing: [], mismatches: [] }
  }

  const marker = await readModelMarker(rootDir)
  if (!marker || marker.modelId !== id) {
    if (exists) {
      const localFiles = await scanLocalModelFiles(rootDir)
      const hasConfig = localFiles.some((file) => file.path === 'config.json')
      const weightFiles = localFiles.filter((file) => file.path.endsWith('.safetensors'))

      if (hasConfig && weightFiles.length > 0) {
        const missing: string[] = []
        const indexFile = localFiles.find((file) => file.path === 'model.safetensors.index.json')
        if (indexFile) {
          try {
            const index = JSON.parse(
              await readFile(join(rootDir, ...indexFile.path.split('/')), 'utf8')
            ) as { weight_map?: unknown }
            if (
              typeof index.weight_map === 'object' &&
              index.weight_map !== null &&
              !Array.isArray(index.weight_map)
            ) {
              const weightPaths = new Set(
                Object.values(index.weight_map).filter(
                  (value): value is string => typeof value === 'string'
                )
              )
              for (const weightPath of weightPaths) {
                try {
                  const weightStat = await stat(join(rootDir, ...weightPath.split('/')))
                  if (!weightStat.isFile()) {
                    missing.push(weightPath)
                  }
                } catch {
                  missing.push(weightPath)
                }
              }
            }
          } catch {
            // A malformed index is handled as an invalid local model below.
            missing.push(indexFile.path)
          }
        }

        if (missing.length > 0) {
          return {
            ...baseStatus,
            state: 'invalid',
            exists,
            files: localFiles.length,
            totalBytes: localFiles.reduce((sum, file) => sum + file.size, 0),
            details: { missing, mismatches: [] },
            message: `Incomplete local model: missing ${missing.join(', ')}.`
          }
        }

        const totalBytes = localFiles.reduce((sum, file) => sum + file.size, 0)
        return {
          ...baseStatus,
          ok: true,
          exists,
          healthy: true,
          valid: true,
          state: 'ready',
          revision: await readExternalModelRevision(rootDir),
          files: localFiles.length,
          totalBytes,
          details: { missing: [], mismatches: [] },
          message: `Model "${id}" is ready from local files.`
        }
      }
    }

    return {
      ...baseStatus,
      state: 'missing',
      message: exists
        ? `Model "${id}" has not been downloaded yet.`
        : `Model "${id}" is not downloaded.`
    }
  }

  const { missing, mismatches, totalBytes } = await getMarkerFiles(rootDir, marker)

  if (missing.length > 0 || mismatches.length > 0) {
    return {
      ...baseStatus,
      revision: marker.revision,
      files: marker.files.length,
      totalBytes,
      state: 'invalid',
      details: { missing, mismatches },
      message: [
        missing.length > 0 ? `Missing files: ${missing.join(', ')}` : undefined,
        mismatches.length > 0 ? `Size mismatches: ${mismatches.join(', ')}` : undefined
      ]
        .filter(Boolean)
        .join('; ')
    }
  }

  return {
    ...baseStatus,
    ok: true,
    healthy: true,
    valid: true,
    state: 'ready',
    revision: marker.revision,
    files: marker.files.length,
    totalBytes,
    details: { missing: [], mismatches: [] },
    message: `Model "${id}" is ready.`
  }
}

async function downloadFile(
  fetchImpl: typeof fetch,
  url: string,
  destination: string,
  timeout: number,
  onBytes?: (received: number) => void
): Promise<number> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout)
    })
  } catch (error) {
    throw new Error(
      `Could not download file (${url}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
  if (!response.ok) {
    throw new Error(`Download failed (${response.status} ${response.statusText}): ${url}`)
  }
  if (!response.body) {
    throw new Error(`Download returned no body: ${url}`)
  }

  await mkdir(dirname(destination), { recursive: true })
  const fileHandle = await open(destination, 'w')
  let received = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
      if (chunk.byteLength === 0) {
        continue
      }
      await fileHandle.write(chunk)
      received += chunk.byteLength
      onBytes?.(received)
    }
  } finally {
    await fileHandle.close()
  }
  return received
}

async function writeModelMarker(
  rootDir: string,
  modelId: string,
  revision: string,
  files: { path: string; size: number }[]
): Promise<void> {
  const marker: ModelMarker = {
    schemaVersion: 1,
    modelId,
    revision,
    files,
    createdAt: new Date().toISOString()
  }
  await writeFile(join(rootDir, MODEL_MARKER_FILE), JSON.stringify(marker, null, 2), 'utf8')
}

async function findFilesToDownload(
  rootDir: string,
  files: ModelFileInfo[],
  force: boolean
): Promise<ModelFileInfo[]> {
  if (force) {
    return files
  }
  const toDownload: ModelFileInfo[] = []
  for (const file of files) {
    const filePath = join(rootDir, ...file.path.split('/'))
    try {
      const fileStat = await stat(filePath)
      if (fileStat.isFile() && (file.size === undefined || fileStat.size === file.size)) {
        continue
      }
    } catch {
      // File is missing — queue it for download.
    }
    toDownload.push(file)
  }
  return toDownload
}

export async function ensureModel(
  modelsRoot: string,
  modelId: string,
  options: ModelOptions = {}
): Promise<ModelEnsureResult> {
  const id = validateModelId(modelId)
  const key = `${modelsRoot}\0${id}`
  const existing = inFlightOperations.get(key)
  if (existing) {
    return existing
  }

  const operation = (async () => {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const timeout = options.timeout ?? 30 * 60_000
    const onProgress = options.onProgress
    const rootDir = getModelRoot(modelsRoot, id)

    const current = await checkModel(modelsRoot, id)

    if (!options.force && current.ok) {
      const existingMarker = await readModelMarker(rootDir)
      if (!existingMarker || existingMarker.modelId !== id) {
        const localFiles = await scanLocalModelFiles(rootDir)
        const revision = current.revision ?? (await readExternalModelRevision(rootDir)) ?? 'local'
        await writeModelMarker(rootDir, id, revision, localFiles)
        const verified = await checkModel(modelsRoot, id)
        if (!verified.ok) {
          throw new Error(verified.message ?? `Model "${id}" failed verification.`)
        }
        return { ...verified, repaired: true }
      }
      onProgress?.({
        phase: 'verifying',
        message: `Verifying ${id}...`
      })
      return { ...current, repaired: false }
    }

    onProgress?.({
      phase: 'listing',
      message: `Listing files for ${id}...`
    })
    const info = await listModelFiles(id, { ...options, fetchImpl })

    const filesToDownload = await findFilesToDownload(rootDir, info.files, options.force === true)
    if (filesToDownload.length === 0) {
      const verified = await checkModel(modelsRoot, id)
      if (!verified.ok) {
        throw new Error(verified.message ?? `Model "${id}" failed verification.`)
      }
      return { ...verified, repaired: false }
    }

    const totalBytes = filesToDownload.reduce((sum, file) => sum + (file.size ?? 0), 0)
    let completedBytes = 0
    let downloadedCount = 0

    onProgress?.({
      phase: 'downloading',
      message: `Downloading ${id}...`
    })

    for (const file of filesToDownload) {
      const destination = join(rootDir, ...file.path.split('/'))
      const tempDestination = `${destination}.part`
      const url = getModelFileUrl(id, info.revision, file.path)
      const expectedSize = file.size
      let received: number

      onProgress?.({
        phase: 'downloading',
        message: `Downloading ${file.path}...`,
        percent: totalBytes > 0 ? Math.round((completedBytes / totalBytes) * 100) : undefined
      })

      try {
        received = await downloadFile(fetchImpl, url, tempDestination, timeout, (bytes) => {
          onProgress?.({
            phase: 'downloading',
            message: `Downloading ${file.path}...`,
            percent:
              totalBytes > 0 ? Math.round(((completedBytes + bytes) / totalBytes) * 100) : undefined
          })
        })
      } catch (error) {
        await rm(tempDestination, { force: true })
        throw error
      }

      if (expectedSize !== undefined && received !== expectedSize) {
        await rm(tempDestination, { force: true })
        throw new Error(
          `Downloaded file "${file.path}" has the wrong size: expected ${expectedSize} bytes, found ${received}.`
        )
      }

      await rename(tempDestination, destination)
      completedBytes += received
      downloadedCount += 1
      onProgress?.({
        phase: 'downloading',
        message: `Downloaded ${downloadedCount}/${filesToDownload.length} files...`,
        percent: totalBytes > 0 ? Math.round((completedBytes / totalBytes) * 100) : undefined
      })
    }

    onProgress?.({
      phase: 'verifying',
      message: `Verifying ${id}...`
    })

    const markerFiles: { path: string; size: number }[] = []
    for (const file of info.files) {
      const filePath = join(rootDir, ...file.path.split('/'))
      const fileStat = await stat(filePath)
      markerFiles.push({ path: file.path, size: fileStat.size })
    }
    await writeModelMarker(rootDir, id, info.revision, markerFiles)

    const verified = await checkModel(modelsRoot, id)
    if (!verified.ok) {
      throw new Error(verified.message ?? `Model "${id}" failed verification.`)
    }

    return { ...verified, repaired: true }
  })()

  inFlightOperations.set(key, operation)
  try {
    return await operation
  } finally {
    inFlightOperations.delete(key)
  }
}

export async function removeModel(modelsRoot: string, modelId: string): Promise<void> {
  const id = validateModelId(modelId)
  const rootDir = getModelRoot(modelsRoot, id)
  await rm(rootDir, { recursive: true, force: true })
}
