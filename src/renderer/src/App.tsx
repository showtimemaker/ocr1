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

function App(): React.JSX.Element {
  const [status, setStatus] = useState<PythonStatus>()
  const [dependenciesStatus, setDependenciesStatus] = useState<PythonDependenciesStatus>()
  const [entryStatus, setEntryStatus] = useState<PythonEntryStatus>()
  const [entryOutput, setEntryOutput] = useState('')
  const [progress, setProgress] = useState<PythonProgress>()
  const [working, setWorking] = useState(false)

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

    return () => {
      active = false
      unsubscribeStatus()
      unsubscribeProgress()
      unsubscribeDependenciesStatus()
      unsubscribeEntryStatus()
      unsubscribeEntryOutput()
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
