import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MODEL_MARKER_FILE,
  SUPPORTED_MODELS,
  checkModel,
  ensureModel,
  getModelFileUrl,
  getModelRoot,
  getSupportedModels,
  listModelFiles,
  removeModel,
  validateModelId
} from './models'

const temporaryDirectories: string[] = []

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocr1-models-test-'))
  temporaryDirectories.push(directory)
  return directory
}

interface FixtureFile {
  path: string
  size: number
}

function makeFetchStub(files: FixtureFile[], sha = 'abc123def'): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input)
    if (url.includes('/tree/')) {
      const entries = files.map((file) => ({ type: 'file', path: file.path, size: file.size }))
      return new Response(JSON.stringify(entries))
    }
    if (url.includes('/api/models/')) {
      return new Response(JSON.stringify({ sha }))
    }
    if (url.includes('/resolve/')) {
      const parts = url.split('/resolve/')[1]
      const path = parts.slice(parts.indexOf('/') + 1)
      const fixture = files.find((file) => file.path === path)
      if (!fixture) {
        return new Response('not found', { status: 404, statusText: 'Not Found' })
      }
      return new Response('x'.repeat(fixture.size))
    }
    throw new Error(`Unexpected URL: ${url}`)
  }) as typeof fetch
}

async function writeMarker(
  rootDir: string,
  modelId: string,
  files: { path: string; size: number }[],
  revision = 'abc123def'
): Promise<void> {
  await mkdir(rootDir, { recursive: true })
  await writeFile(
    join(rootDir, MODEL_MARKER_FILE),
    JSON.stringify(
      {
        schemaVersion: 1,
        modelId,
        revision,
        files,
        createdAt: new Date().toISOString()
      },
      null,
      2
    ),
    'utf8'
  )
}

async function writeModelFile(rootDir: string, filePath: string, size: number): Promise<void> {
  const destination = join(rootDir, ...filePath.split('/'))
  await mkdir(join(destination, '..'), { recursive: true })
  await writeFile(destination, 'x'.repeat(size), 'utf8')
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  )
})

describe('model id validation', () => {
  it('accepts valid owner/name ids', () => {
    expect(validateModelId('mlx-community/Unlimited-OCR-2-8bit')).toBe(
      'mlx-community/Unlimited-OCR-2-8bit'
    )
    expect(validateModelId('  owner/name.with-dots_and_underscores  ')).toBe(
      'owner/name.with-dots_and_underscores'
    )
  })

  it('rejects invalid ids', () => {
    expect(() => validateModelId('')).toThrow('expected "<owner>/<name>"')
    expect(() => validateModelId('not-a-model')).toThrow('expected "<owner>/<name>"')
    expect(() => validateModelId('a/b/c')).toThrow('expected "<owner>/<name>"')
    expect(() => validateModelId('owner/')).toThrow()
    expect(() => validateModelId('/name')).toThrow()
    expect(() => validateModelId('../evil')).toThrow()
    expect(() => validateModelId('owner/..')).toThrow()
    expect(() => validateModelId(123)).toThrow('must be a string')
  })
})

describe('model paths and catalog', () => {
  it('maps a model id to a nested directory', () => {
    expect(getModelRoot('/tmp/models', 'mlx-community/Unlimited-OCR-2-8bit')).toBe(
      join('/tmp/models', 'mlx-community', 'Unlimited-OCR-2-8bit')
    )
  })

  it('builds the resolve URL for a file', () => {
    expect(getModelFileUrl('owner/name', 'rev1', 'model.safetensors')).toBe(
      'https://huggingface.co/owner/name/resolve/rev1/model.safetensors'
    )
  })

  it('lists the supported mlx-community models ordered by Hugging Face downloads', () => {
    const models = getSupportedModels()
    expect(models.map((model) => model.name)).toEqual([
      'GLM-OCR',
      'olmOCR-2',
      'PaddleOCR-VL-1.5',
      'DeepSeek-OCR',
      'Unlimited-OCR-2',
      'DeepSeek-OCR-2',
      'dots.ocr',
      'Unlimited-OCR',
      'typhoon-ocr1.5'
    ])

    const repos = models.flatMap((model) => model.quantizations.map((item) => item.repo))
    expect(repos).toHaveLength(new Set(repos).size)

    for (const model of models) {
      const ids = model.quantizations.map((quantization) => quantization.id)
      expect(ids).not.toContain('')
      expect(new Set(ids).size).toBe(ids.length)
      for (const quantization of model.quantizations) {
        expect(quantization.repo.startsWith('mlx-community/')).toBe(true)
        expect(validateModelId(quantization.repo)).toBe(quantization.repo)
      }
    }

    // The returned list must not leak mutable references to the catalog.
    models[0].name = 'mutated'
    models[0].quantizations[0].repo = 'mutated/mutated'
    expect(SUPPORTED_MODELS[0].name).not.toBe('mutated')
    expect(SUPPORTED_MODELS[0].quantizations[0].repo).not.toBe('mutated/mutated')
  })
})

describe('model checks', () => {
  it('reports a missing model', async () => {
    const directory = await makeTemporaryDirectory()
    const status = await checkModel(directory, 'owner/name')
    expect(status.ok).toBe(false)
    expect(status.state).toBe('missing')
    expect(status.exists).toBe(false)
  })

  it('reports a ready model with a valid marker', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = getModelRoot(directory, 'owner/name')
    await writeModelFile(rootDir, 'config.json', 10)
    await writeModelFile(rootDir, 'model.safetensors', 20)
    await writeMarker(rootDir, 'owner/name', [
      { path: 'config.json', size: 10 },
      { path: 'model.safetensors', size: 20 }
    ])

    const status = await checkModel(directory, 'owner/name')
    expect(status.ok).toBe(true)
    expect(status.state).toBe('ready')
    expect(status.files).toBe(2)
    expect(status.totalBytes).toBe(30)
  })

  it('reports a model as missing when the marker belongs to another model', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = getModelRoot(directory, 'owner/name')
    await writeModelFile(rootDir, 'config.json', 10)
    await writeMarker(rootDir, 'owner/other', [{ path: 'config.json', size: 10 }])

    const status = await checkModel(directory, 'owner/name')
    expect(status.state).toBe('missing')
    expect(status.ok).toBe(false)
  })

  it('reports invalid when a file is missing or has the wrong size', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = getModelRoot(directory, 'owner/name')
    await writeModelFile(rootDir, 'config.json', 10)
    await writeModelFile(rootDir, 'model.safetensors', 999)
    await writeMarker(rootDir, 'owner/name', [
      { path: 'config.json', size: 10 },
      { path: 'model.safetensors', size: 20 },
      { path: 'tokenizer.json', size: 5 }
    ])

    const status = await checkModel(directory, 'owner/name')
    expect(status.ok).toBe(false)
    expect(status.state).toBe('invalid')
    expect(status.details.missing).toContain('tokenizer.json')
    expect(status.details.mismatches.length).toBe(1)
  })

  it('recognizes a complete externally downloaded model directory without an app marker', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = getModelRoot(directory, 'owner/name')
    await writeModelFile(rootDir, 'config.json', 10)
    await writeModelFile(rootDir, 'model.safetensors', 20)
    await mkdir(join(rootDir, '.hfd'), { recursive: true })
    await writeFile(
      join(rootDir, '.hfd', 'repo_metadata.json'),
      JSON.stringify({ sha: 'external-revision' }),
      'utf8'
    )

    const status = await checkModel(directory, 'owner/name')

    expect(status.ok).toBe(true)
    expect(status.state).toBe('ready')
    expect(status.revision).toBe('external-revision')
    expect(status.files).toBe(2)
    expect(status.totalBytes).toBe(30)
  })

  it('adds an app marker for an externally downloaded model', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = getModelRoot(directory, 'owner/name')
    await writeModelFile(rootDir, 'config.json', 10)
    await writeModelFile(rootDir, 'model.safetensors', 20)

    let networkCalls = 0
    const fetchImpl = (async () => {
      networkCalls += 1
      throw new Error('network unavailable')
    }) as typeof fetch

    const result = await ensureModel(directory, 'owner/name', {
      fetchImpl
    })

    expect(result.ok).toBe(true)
    expect(result.repaired).toBe(true)
    expect(networkCalls).toBe(0)
    const marker = JSON.parse(await readFile(join(rootDir, MODEL_MARKER_FILE), 'utf8'))
    expect(marker.modelId).toBe('owner/name')
    expect(marker.files).toHaveLength(2)
  })
})

describe('model file listing', () => {
  it('skips demo assets and metadata files', async () => {
    const directory = await makeTemporaryDirectory()
    const fetchImpl = makeFetchStub([
      { path: 'config.json', size: 10 },
      { path: 'assets/logo.png', size: 5 },
      { path: '.gitattributes', size: 3 },
      { path: 'model.safetensors', size: 20 }
    ])
    const info = await listModelFiles('owner/name', { fetchImpl })
    expect(info.revision).toBe('abc123def')
    expect(info.files.map((file) => file.path)).toEqual(['config.json', 'model.safetensors'])
    void directory
  })
})

describe('model ensure', () => {
  const files: FixtureFile[] = [
    { path: 'config.json', size: 10 },
    { path: 'model.safetensors', size: 20 }
  ]

  it('downloads missing files and writes a marker', async () => {
    const directory = await makeTemporaryDirectory()
    const fetchImpl = makeFetchStub(files)
    const progressPhases: string[] = []

    const result = await ensureModel(directory, 'owner/name', {
      fetchImpl,
      onProgress: (progress) => progressPhases.push(progress.phase)
    })

    expect(result.repaired).toBe(true)
    expect(result.ok).toBe(true)
    expect(result.state).toBe('ready')
    expect(result.files).toBe(2)
    expect(progressPhases).toContain('listing')
    expect(progressPhases).toContain('downloading')
    expect(progressPhases).toContain('verifying')

    const rootDir = getModelRoot(directory, 'owner/name')
    const marker = JSON.parse(await readFile(join(rootDir, MODEL_MARKER_FILE), 'utf8'))
    expect(marker.modelId).toBe('owner/name')
    expect(marker.revision).toBe('abc123def')
    expect(marker.files).toHaveLength(2)
    const configStat = await stat(join(rootDir, 'config.json'))
    expect(configStat.size).toBe(10)
  })

  it('does not re-download when the model is already ready', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = getModelRoot(directory, 'owner/name')
    await writeModelFile(rootDir, 'config.json', 10)
    await writeModelFile(rootDir, 'model.safetensors', 20)
    await writeMarker(rootDir, 'owner/name', [
      { path: 'config.json', size: 10 },
      { path: 'model.safetensors', size: 20 }
    ])

    let resolveCalls = 0
    const fetchImpl = (async (input: unknown) => {
      const url = String(input)
      if (url.includes('/resolve/')) {
        resolveCalls += 1
        return new Response('x'.repeat(1))
      }
      if (url.includes('/tree/')) {
        return new Response(
          JSON.stringify(files.map((file) => ({ type: 'file', path: file.path, size: file.size })))
        )
      }
      return new Response(JSON.stringify({ sha: 'abc123def' }))
    }) as typeof fetch

    const result = await ensureModel(directory, 'owner/name', { fetchImpl })
    expect(result.repaired).toBe(false)
    expect(resolveCalls).toBe(0)
  })

  it('re-downloads when forced', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = getModelRoot(directory, 'owner/name')
    await writeModelFile(rootDir, 'config.json', 10)
    await writeModelFile(rootDir, 'model.safetensors', 20)
    await writeMarker(rootDir, 'owner/name', [
      { path: 'config.json', size: 10 },
      { path: 'model.safetensors', size: 20 }
    ])

    let resolveCalls = 0
    const baseFetch = makeFetchStub(files)
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/resolve/')) {
        resolveCalls += 1
      }
      return baseFetch(url as never, init)
    }) as typeof fetch

    const forced = await ensureModel(directory, 'owner/name', { fetchImpl, force: true })
    expect(forced.repaired).toBe(true)
    expect(resolveCalls).toBe(2)
  })

  it('fails when the downloaded size does not match', async () => {
    const directory = await makeTemporaryDirectory()
    const fetchImpl = makeFetchStub([{ path: 'config.json', size: 10 }])
    // Override the stub so the downloaded content is shorter than the declared size.
    const lyingFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/resolve/')) {
        return new Response('xx')
      }
      return fetchImpl(url as never, init)
    }) as typeof fetch

    await expect(ensureModel(directory, 'owner/name', { fetchImpl: lyingFetch })).rejects.toThrow(
      'wrong size'
    )
  })

  it('removes a model directory', async () => {
    const directory = await makeTemporaryDirectory()
    const rootDir = getModelRoot(directory, 'owner/name')
    await writeModelFile(rootDir, 'config.json', 10)

    await removeModel(directory, 'owner/name')

    await expect(stat(rootDir)).rejects.toThrow()
  })
})
