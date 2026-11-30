import { useEffect, useState } from 'react'

type PythonStatus = {
  ok: boolean
  exists: boolean
  healthy: boolean
  valid: boolean
  state: 'ready' | 'missing' | 'invalid' | 'unsupported'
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

type PythonProgress = {
  phase: 'checking' | 'downloading' | 'extracting' | 'verifying' | 'installing' | 'running'
  message: string
  percent?: number
}

type PythonDependenciesStatus = {
  ok: boolean
  exists: boolean
  healthy: boolean
  valid: boolean
  state: 'ready' | 'missing' | 'invalid'
  rootDir: string
  requirementsPath: string
  requirementsHash?: string
  markerPath: string
  details: {
    missing: string[]
    mismatches: string[]
    invalid: string[]
  }
  python: PythonStatus
  message?: string
}

type PythonEntryStatus = {
  running: boolean
  pid?: number
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  message: string
}

type PythonEntryOutput = {
  stream: 'stdout' | 'stderr'
  text: string
}

type SupportedModel = {
  name: string
  description: string
  license: string
  quantizations: {
    id: string
    label: string
    repo: string
  }[]
}

type ModelProgress = {
  phase: 'listing' | 'downloading' | 'verifying'
  message: string
  percent?: number
}

type ModelProgressEvent = ModelProgress & {
  modelId: string
}

type ModelStatus = {
  ok: boolean
  exists: boolean
  healthy: boolean
  valid: boolean
  state: 'ready' | 'missing' | 'invalid'
  modelId: string
  rootDir: string
  revision?: string
  files: number
  totalBytes?: number
  details: {
    missing: string[]
    mismatches: string[]
  }
  message?: string
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes <= 0) {
    return ''
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const value = bytes / Math.pow(1024, exponent)
  return `${value.toFixed(value >= 100 || exponent === 0 ? 0 : 1)} ${units[exponent]}`
}

function getDefaultQuantizationId(model: SupportedModel): string {
  return (
    model.quantizations.find((item) => item.id === '8bit')?.id ?? model.quantizations[0]?.id ?? ''
  )
}

function getQuantizationRepo(model: SupportedModel, quantizationId: string): string {
  const quantization =
    model.quantizations.find((item) => item.id === quantizationId) ?? model.quantizations[0]
  return quantization?.repo ?? ''
}

function App(): React.JSX.Element {
  const [status, setStatus] = useState<PythonStatus>()
  const [dependenciesStatus, setDependenciesStatus] = useState<PythonDependenciesStatus>()
  const [entryStatus, setEntryStatus] = useState<PythonEntryStatus>()
  const [entryOutput, setEntryOutput] = useState('')
  const [progress, setProgress] = useState<PythonProgress>()
  const [working, setWorking] = useState(false)
  const [models, setModels] = useState<SupportedModel[]>([])
  const [modelStatuses, setModelStatuses] = useState<Record<string, ModelStatus>>({})
  const [modelProgress, setModelProgress] = useState<ModelProgressEvent>()
  const [modelWorking, setModelWorking] = useState(false)
  const [selectedQuantizations, setSelectedQuantizations] = useState<Record<string, string>>({})
  const [customModelId, setCustomModelId] = useState('')
  const [modelLoadingId, setModelLoadingId] = useState<string>()
  const [loadedModelPaths, setLoadedModelPaths] = useState<Record<string, string>>({})

  useEffect(() => {
    let active = true

    void window.api
      .getPythonStatus()
      .then((nextStatus: PythonStatus) => {
        if (active) setStatus(nextStatus)
      })
      .catch((error: unknown) => {
        if (active) {
          setStatus({
            ok: false,
            exists: false,
            healthy: false,
            valid: false,
            state: 'invalid',
            rootDir: '',
            expectedVersion: '3.15.2',
            platform: 'darwin',
            arch: 'unknown',
            message: error instanceof Error ? error.message : String(error)
          })
        }
      })

    void window.api
      .getPythonDependenciesStatus()
      .then((nextStatus: PythonDependenciesStatus) => {
        if (active) setDependenciesStatus(nextStatus)
      })
      .catch((error: unknown) => {
        if (active) {
          setDependenciesStatus((previous) =>
            previous
              ? {
                  ...previous,
                  ok: false,
                  healthy: false,
                  valid: false,
                  state: 'invalid',
                  message: error instanceof Error ? error.message : String(error)
                }
              : undefined
          )
        }
      })

    void window.api
      .getPythonEntryStatus()
      .then((nextStatus: PythonEntryStatus) => {
        if (active) setEntryStatus(nextStatus)
      })
      .catch(() => undefined)

    const unsubscribeStatus = window.api.onPythonStatus((nextStatus) => {
      setStatus(nextStatus as PythonStatus)
    })
    const unsubscribeProgress = window.api.onPythonProgress((nextProgress) => {
      setProgress(nextProgress as PythonProgress)
    })
    const unsubscribeDependenciesStatus = window.api.onPythonDependenciesStatus((nextStatus) => {
      setDependenciesStatus(nextStatus as PythonDependenciesStatus)
    })
    const unsubscribeEntryStatus = window.api.onPythonEntryStatus((nextStatus) => {
      setEntryStatus(nextStatus as PythonEntryStatus)
    })
    const unsubscribeEntryOutput = window.api.onPythonEntryOutput((nextOutput) => {
      const output = nextOutput as PythonEntryOutput
      setEntryOutput((previous) => `${previous}${output.text}`)
    })

    void window.api
      .listModels()
      .then((list) => {
        const items = (list as SupportedModel[]) ?? []
        if (!active) return
        setModels(items)
        for (const item of items) {
          const repo = getQuantizationRepo(item, getDefaultQuantizationId(item))
          if (!repo) continue
          void window.api
            .getModelStatus(repo)
            .then((nextStatus) => {
              if (active) {
                setModelStatuses((previous) => ({
                  ...previous,
                  [repo]: nextStatus as ModelStatus
                }))
              }
            })
            .catch(() => undefined)
        }
      })
      .catch(() => undefined)

    const unsubscribeModelProgress = window.api.onModelProgress((nextProgress) => {
      setModelProgress(nextProgress as ModelProgressEvent)
    })

    return () => {
      active = false
      unsubscribeStatus()
      unsubscribeProgress()
      unsubscribeDependenciesStatus()
      unsubscribeEntryStatus()
      unsubscribeEntryOutput()
      unsubscribeModelProgress()
    }
  }, [])

  async function ensurePython(force = false): Promise<void> {
    setWorking(true)
    setProgress(undefined)
    try {
      const nextStatus = force ? await window.api.repairPython() : await window.api.ensurePython()
      setStatus(nextStatus as PythonStatus)
    } catch (error) {
      setStatus((previous) =>
        previous
          ? {
              ...previous,
              ok: false,
              healthy: false,
              valid: false,
              state: 'invalid',
              message: error instanceof Error ? error.message : String(error)
            }
          : undefined
      )
    } finally {
      setWorking(false)
      setProgress(undefined)
    }
  }

  async function startPythonEntry(): Promise<void> {
    setWorking(true)
    setEntryOutput('')
    try {
      const nextStatus = await window.api.startPythonEntry([])
      setEntryStatus(nextStatus as PythonEntryStatus)
    } catch (error) {
      setEntryStatus({
        running: false,
        message: error instanceof Error ? error.message : String(error)
      })
    } finally {
      setWorking(false)
    }
  }

  async function stopPythonEntry(): Promise<void> {
    try {
      const nextStatus = await window.api.stopPythonEntry()
      setEntryStatus(nextStatus as PythonEntryStatus)
    } catch (error) {
      setEntryStatus({
        running: false,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }

  function emptyModelStatus(modelId: string): ModelStatus {
    return {
      ok: false,
      exists: false,
      healthy: false,
      valid: false,
      state: 'missing',
      modelId,
      rootDir: '',
      files: 0,
      details: { missing: [], mismatches: [] }
    }
  }

  async function downloadModel(modelId: string): Promise<void> {
    const id = modelId.trim()
    if (!id) {
      return
    }
    setModelWorking(true)
    setModelProgress(undefined)
    try {
      const next = await window.api.ensureModel(id)
      setModelStatuses((previous) => ({ ...previous, [id]: next as ModelStatus }))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setModelStatuses((previous) => ({
        ...previous,
        [id]: {
          ...(previous[id] ?? emptyModelStatus(id)),
          ok: false,
          healthy: false,
          valid: false,
          state: 'invalid',
          message
        }
      }))
    } finally {
      setModelWorking(false)
      setModelProgress(undefined)
    }
  }

  async function removeModel(modelId: string): Promise<void> {
    const id = modelId.trim()
    if (!id) {
      return
    }
    setModelWorking(true)
    try {
      await window.api.removeModel(id)
      setModelStatuses((previous) => ({
        ...previous,
        [id]: {
          ...(previous[id] ?? emptyModelStatus(id)),
          ...emptyModelStatus(id),
          message: 'Model removed.'
        }
      }))
    } catch (error) {
      setModelStatuses((previous) => ({
        ...previous,
        [id]: {
          ...(previous[id] ?? emptyModelStatus(id)),
          state: 'invalid',
          message: error instanceof Error ? error.message : String(error)
        }
      }))
    } finally {
      setModelWorking(false)
    }
  }

  async function loadLocalModel(modelStatus: ModelStatus): Promise<void> {
    if (!modelStatus.ok || !modelStatus.rootDir) {
      return
    }

    setModelLoadingId(modelStatus.rootDir)
    try {
      const response = (await window.api.loadLocalModel(modelStatus.rootDir)) as {
        ok?: boolean
        error?: string
        result?: { model_path?: string }
      }
      if (response.ok) {
        const loadedPath = response.result?.model_path ?? modelStatus.rootDir
        setLoadedModelPaths((previous) => ({
          ...previous,
          [modelStatus.rootDir]: loadedPath
        }))
        setEntryOutput((previous) => `${previous}Loaded local model: ${loadedPath}\n`)
      } else {
        setEntryOutput(
          (previous) => `${previous}Model load failed: ${response.error ?? 'Unknown error'}\n`
        )
      }
    } catch (error) {
      setEntryOutput(
        (previous) =>
          `${previous}Model load failed: ${error instanceof Error ? error.message : String(error)}\n`
      )
    } finally {
      setModelLoadingId(undefined)
    }
  }

  const statusText =
    status?.state === 'ready'
      ? `Python ${status.version ?? status.expectedVersion} ready`
      : status?.state === 'unsupported'
        ? 'This platform is not supported'
        : status?.state === 'invalid'
          ? 'Python environment needs repair'
          : 'Python environment missing'

  const dependenciesStatusText =
    dependenciesStatus?.state === 'ready'
      ? 'Requirements installed'
      : dependenciesStatus?.state === 'invalid'
        ? 'Dependencies need repair'
        : 'Dependencies missing'

  return (
    <div className="flex min-h-screen items-center justify-center bg-neutral-900 px-6 text-neutral-100">
      <main className="w-full max-w-xl rounded-2xl border border-neutral-700 bg-neutral-950 p-6 shadow-2xl">
        <h1 className="text-2xl font-semibold tracking-wide">ocr1</h1>
        <section className="mt-5 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-sm text-neutral-400">Standalone runtime</p>
              <p className="mt-1 font-medium">{statusText}</p>
            </div>
            <span
              className={`h-3 w-3 shrink-0 rounded-full ${
                status?.ok ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
          </div>
          {status?.message && (
            <p className="mt-3 break-words text-sm text-neutral-400">{status.message}</p>
          )}
          {progress?.message && <p className="mt-3 text-sm text-sky-300">{progress.message}</p>}
          {status?.rootDir && (
            <p className="mt-3 break-all text-xs text-neutral-500">{status.rootDir}</p>
          )}
        </section>
        <section className="mt-3 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-sm text-neutral-400">resources/python/requirements.txt</p>
              <p className="mt-1 font-medium">{dependenciesStatusText}</p>
            </div>
            <span
              className={`h-3 w-3 shrink-0 rounded-full ${
                dependenciesStatus?.ok ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
          </div>
          {dependenciesStatus?.message && (
            <p className="mt-3 break-words text-sm text-neutral-400">
              {dependenciesStatus.message}
            </p>
          )}
        </section>
        {entryStatus && (
          <section className="mt-3 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
            <p className="text-sm text-neutral-400">resources/python/main.py</p>
            <p className="mt-1 font-medium">
              {entryStatus.running ? 'Python entry running' : entryStatus.message}
            </p>
            {entryOutput && (
              <pre className="mt-3 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-neutral-950 p-3 text-xs text-neutral-300">
                {entryOutput}
              </pre>
            )}
          </section>
        )}
        <section className="mt-3 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-sm text-neutral-400">Hugging Face models</p>
              <p className="mt-1 font-medium">mlx-community OCR models</p>
            </div>
            {modelProgress?.percent !== undefined && (
              <span className="text-sm font-medium text-sky-300">{modelProgress.percent}%</span>
            )}
          </div>

          <div className="mt-3 space-y-2">
            {models.map((model) => {
              const selectedQuantizationId =
                selectedQuantizations[model.name] ?? getDefaultQuantizationId(model)
              const repo = getQuantizationRepo(model, selectedQuantizationId)
              const modelStatus = modelStatuses[repo]
              const isReady = modelStatus?.ok === true
              return (
                <div
                  key={model.name}
                  className="rounded-lg border border-neutral-800 bg-neutral-950 p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{model.name}</p>
                      <p className="truncate text-xs text-neutral-500">{repo}</p>
                      <p className="mt-1 line-clamp-2 text-xs text-neutral-400">
                        {model.description}
                      </p>
                    </div>
                    <span
                      className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${
                        isReady ? 'bg-emerald-400' : 'bg-amber-400'
                      }`}
                    />
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                    <select
                      value={selectedQuantizationId}
                      onChange={(event) => {
                        const quantizationId = event.target.value
                        setSelectedQuantizations((previous) => ({
                          ...previous,
                          [model.name]: quantizationId
                        }))
                        const nextRepo = getQuantizationRepo(model, quantizationId)
                        void window.api
                          .getModelStatus(nextRepo)
                          .then((nextStatus) => {
                            setModelStatuses((previous) => ({
                              ...previous,
                              [nextRepo]: nextStatus as ModelStatus
                            }))
                          })
                          .catch(() => undefined)
                      }}
                      className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-1.5 text-xs font-medium text-neutral-100 focus:border-sky-500 focus:outline-none"
                    >
                      {model.quantizations.map((quantization) => (
                        <option key={quantization.id} value={quantization.id}>
                          {quantization.label}
                        </option>
                      ))}
                    </select>
                    <span className="text-neutral-400">
                      {isReady
                        ? 'Downloaded'
                        : modelStatus?.state === 'invalid'
                          ? 'Needs repair'
                          : 'Not downloaded'}
                    </span>
                    {modelStatus?.totalBytes !== undefined && (
                      <span className="text-neutral-500">
                        {formatBytes(modelStatus.totalBytes)}
                      </span>
                    )}
                    <div className="ml-auto flex gap-2">
                      {isReady && (
                        <button
                          type="button"
                          disabled={modelLoadingId !== undefined}
                          onClick={() => void loadLocalModel(modelStatus)}
                          className="rounded-md border border-emerald-700 px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {modelLoadingId === modelStatus.rootDir
                            ? 'Loading...'
                            : loadedModelPaths[modelStatus.rootDir]
                              ? 'Loaded locally'
                              : 'Load locally'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={modelWorking}
                        onClick={() => void downloadModel(repo)}
                        className="rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {modelWorking && modelProgress?.modelId === repo
                          ? 'Working...'
                          : isReady
                            ? 'Re-check'
                            : 'Download'}
                      </button>
                      <button
                        type="button"
                        disabled={modelWorking}
                        onClick={() => void removeModel(repo)}
                        className="rounded-md border border-neutral-700 px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  {modelStatus?.message && (
                    <p className="mt-2 break-words text-xs text-neutral-400">
                      {modelStatus.message}
                    </p>
                  )}
                </div>
              )
            })}
          </div>

          {modelProgress && (
            <div className="mt-3">
              <div className="flex items-center justify-between gap-3 text-xs text-sky-300">
                <span className="break-all">{modelProgress.message}</span>
                {modelProgress.percent !== undefined && <span>{modelProgress.percent}%</span>}
              </div>
              {modelProgress.percent !== undefined && (
                <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-neutral-800">
                  <div
                    className="h-full rounded-full bg-sky-500 transition-all"
                    style={{ width: `${modelProgress.percent}%` }}
                  />
                </div>
              )}
            </div>
          )}

          <div className="mt-3 flex gap-2">
            <input
              type="text"
              value={customModelId}
              onChange={(event) => setCustomModelId(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  void downloadModel(customModelId)
                }
              }}
              placeholder="owner/model-name (e.g. mlx-community/Qwen2-VL-2B-Instruct-8bit)"
              className="min-w-0 flex-1 rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 placeholder:text-neutral-500 focus:border-sky-500 focus:outline-none"
            />
            <button
              type="button"
              disabled={modelWorking || !customModelId.trim()}
              onClick={() => void downloadModel(customModelId)}
              className="shrink-0 rounded-md border border-neutral-700 px-3 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
            >
              Check / Download
            </button>
          </div>
          {customModelId.trim() && modelStatuses[customModelId.trim()] && (
            <p className="mt-2 break-words text-xs text-neutral-400">
              {modelStatuses[customModelId.trim()].message ??
                `Model "${customModelId.trim()}" is ready.`}
            </p>
          )}
        </section>

        <div className="mt-4 flex flex-wrap gap-3">
          <button
            type="button"
            disabled={working}
            onClick={() => void ensurePython(false)}
            className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
          >
            {working ? 'Working...' : 'Check / Install'}
          </button>
          <button
            type="button"
            disabled={working}
            onClick={() => void ensurePython(true)}
            className="rounded-lg border border-neutral-700 px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
          >
            Reinstall
          </button>
          {entryStatus?.running ? (
            <button
              type="button"
              onClick={() => void stopPythonEntry()}
              className="rounded-lg border border-red-700 px-4 py-2 text-sm font-medium"
            >
              Stop entry
            </button>
          ) : (
            <button
              type="button"
              disabled={working || !status?.ok || !dependenciesStatus?.ok}
              onClick={() => void startPythonEntry()}
              className="rounded-lg border border-neutral-700 px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
            >
              Start entry
            </button>
          )}
        </div>
      </main>
    </div>
  )
}

export default App
