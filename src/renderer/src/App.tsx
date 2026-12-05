import React, { useEffect, useMemo, useRef, useState } from 'react'
import { PDFViewer } from './PDFViewer'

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

type OCRResponse = {
  id?: string
  ok: boolean
  action?: string
  result?: {
    model_path?: string
    text?: string
    result?: {
      text?: string
      raw_text?: string
      blocks?: OCRBlock[]
      pages?: OCRPage[]
      previews?: OCRPreview[]
    }
  }
  error?: string
}

type SelectFilesResponse = {
  canceled: boolean
  paths: string[]
}

type SaveTextResponse = {
  canceled: boolean
  filePath?: string
  message?: string
}

type OCRBlock = {
  id: string
  page: number
  label: string
  level?: number
  mergePrev?: boolean
  text: string
  x: number
  y: number
  width: number
  height: number
}

type OCRPage = {
  page: number
  text: string
}

type OCRPreview = {
  page: number
  source_path: string
  preview_path: string
  previewPath?: string
  previewUrl?: string
  source_page: number
}

type SourcePreview = {
  filePath: string
  mimeType: string
  previewUrl?: string
  error?: string
}

type SourcePreviewResponse = {
  ok: boolean
  filePath?: string
  mimeType?: string
  previewUrl?: string
  error?: string
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes <= 0) return ''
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

function fileName(filePath: string): string {
  return filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath
}

function fileExtension(filePath: string): string {
  const name = fileName(filePath)
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

function isPdf(filePath: string): boolean {
  return fileExtension(filePath) === 'pdf'
}

function baseOCRLabel(label: string): string {
  const normalized = label.trim().toLowerCase()
  for (const prefix of ['append_', 'cross_']) {
    if (normalized.startsWith(prefix)) return normalized.slice(prefix.length)
  }
  return normalized
}

function formatOCRLabel(label: string): string {
  const normalized = label.trim().replace(/_/g, ' ')
  if (!normalized) return 'Text'
  return normalized.replace(/\b\w/g, (character) => character.toUpperCase())
}

function decodeHtmlEntities(value: string): string {
  if (typeof document === 'undefined') return value
  const textarea = document.createElement('textarea')
  textarea.innerHTML = value
  return textarea.value
}

function stripHtml(value: string): string {
  return decodeHtmlEntities(
    value
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

function parseHtmlTable(tableHtml: string): {
  rows: { header: boolean; cells: string[] }[]
} {
  const rows: { header: boolean; cells: string[] }[] = []
  const rowMatches = tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)
  for (const rowMatch of rowMatches) {
    const rowHtml = rowMatch[1]
    const cells: string[] = []
    let header = false
    const cellMatches = rowHtml.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)
    for (const cellMatch of cellMatches) {
      if (cellMatch[1].toLowerCase() === 'th') header = true
      cells.push(stripHtml(cellMatch[2]))
    }
    if (cells.length > 0) rows.push({ header, cells })
  }
  return { rows }
}

function renderInlineText(value: string): React.ReactNode {
  const pieces = value.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return pieces.map((piece, index) => {
    if (piece.startsWith('**') && piece.endsWith('**')) {
      return <strong key={index}>{piece.slice(2, -2)}</strong>
    }
    if (piece.startsWith('`') && piece.endsWith('`')) {
      return (
        <code
          key={index}
          className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[0.9em] text-slate-800"
        >
          {piece.slice(1, -1)}
        </code>
      )
    }
    return <React.Fragment key={index}>{piece}</React.Fragment>
  })
}

function renderRichOCRText(text: string): React.ReactNode {
  const elements: React.ReactNode[] = []
  const mixedPattern =
    /\$\$([\s\S]*?)\$\$|<table\b[^>]*>[\s\S]*?<\/table>|```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)```/gi
  let cursor = 0
  let match: RegExpExecArray | null
  let elementIndex = 0

  function appendPlainText(value: string): void {
    if (!value.trim()) return
    const paragraphs: React.ReactNode[] = []
    let lines: string[] = []

    const flushLines = (): void => {
      if (lines.length === 0) return
      paragraphs.push(
        <p key={`paragraph-${elementIndex}-${paragraphs.length}`} className="leading-7">
          {renderInlineText(lines.join('\n'))}
        </p>
      )
      lines = []
    }

    for (const line of value.replace(/\r/g, '').split('\n')) {
      const heading = line.match(/^(#{1,6})\s+(.+)$/)
      if (heading) {
        flushLines()
        const level = heading[1].length
        const content = heading[2]
        if (level === 1) {
          paragraphs.push(
            <h1
              key={`heading-${elementIndex}-${paragraphs.length}`}
              className="mb-3 mt-2 text-2xl font-bold text-slate-950"
            >
              {renderInlineText(content)}
            </h1>
          )
        } else if (level === 2) {
          paragraphs.push(
            <h2
              key={`heading-${elementIndex}-${paragraphs.length}`}
              className="mb-2 mt-4 text-xl font-semibold text-slate-900"
            >
              {renderInlineText(content)}
            </h2>
          )
        } else if (level === 3) {
          paragraphs.push(
            <h3
              key={`heading-${elementIndex}-${paragraphs.length}`}
              className="mb-2 mt-3 text-base font-semibold text-slate-900"
            >
              {renderInlineText(content)}
            </h3>
          )
        } else {
          paragraphs.push(
            <h4
              key={`heading-${elementIndex}-${paragraphs.length}`}
              className="mb-1 mt-2 text-sm font-semibold text-slate-800"
            >
              {renderInlineText(content)}
            </h4>
          )
        }
      } else if (/^[-*]\s+/.test(line)) {
        flushLines()
        paragraphs.push(
          <div key={`list-${elementIndex}-${paragraphs.length}`} className="flex gap-2 leading-7">
            <span className="mt-[11px] h-1.5 w-1.5 shrink-0 rounded-full bg-slate-500" />
            <span>{renderInlineText(line.replace(/^[-*]\s+/, ''))}</span>
          </div>
        )
      } else if (/^\d+\.\s+/.test(line)) {
        flushLines()
        paragraphs.push(
          <div key={`ordered-${elementIndex}-${paragraphs.length}`} className="leading-7">
            {renderInlineText(line)}
          </div>
        )
      } else if (/^-{3,}$/.test(line)) {
        flushLines()
        paragraphs.push(
          <hr key={`rule-${elementIndex}-${paragraphs.length}`} className="my-3 border-slate-200" />
        )
      } else if (!line.trim()) {
        flushLines()
      } else {
        lines.push(line)
      }
    }
    flushLines()
    elements.push(
      <div key={`text-${elementIndex++}`} className="space-y-1 text-sm text-slate-700">
        {paragraphs}
      </div>
    )
  }

  while ((match = mixedPattern.exec(text)) !== null) {
    appendPlainText(text.slice(cursor, match.index))
    const matchText = match[0]
    if (matchText.toLowerCase().startsWith('<table')) {
      const table = parseHtmlTable(matchText)
      elements.push(
        <div
          key={`table-${elementIndex++}`}
          className="my-3 max-w-full overflow-auto rounded-lg border border-slate-200"
        >
          <table className="w-full border-collapse text-left text-xs text-slate-700">
            <tbody>
              {table.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className={rowIndex % 2 === 0 ? 'bg-slate-50' : 'bg-white'}>
                  {row.cells.map((cell, cellIndex) =>
                    row.header ? (
                      <th
                        key={cellIndex}
                        className="border-b border-r border-slate-200 px-3 py-2 font-semibold text-slate-800 last:border-r-0"
                      >
                        {renderInlineText(cell)}
                      </th>
                    ) : (
                      <td
                        key={cellIndex}
                        className="border-b border-r border-slate-200 px-3 py-2 last:border-r-0"
                      >
                        {renderInlineText(cell)}
                      </td>
                    )
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    } else {
      if (matchText.startsWith('```')) {
        const code = (match[2] ?? '').replace(/\n$/, '')
        elements.push(
          <pre
            key={`code-${elementIndex++}`}
            className="my-3 overflow-x-auto rounded-lg border border-slate-700 bg-slate-950 px-4 py-3 font-mono text-xs leading-6 text-slate-100"
          >
            {code}
          </pre>
        )
      } else {
        const formula = (match[1] ?? '').trim()
        elements.push(
          <div
            key={`formula-${elementIndex++}`}
            className="my-3 overflow-x-auto rounded-lg border border-violet-200 bg-violet-50 px-4 py-3 text-center font-mono text-sm text-violet-950"
          >
            {formula}
          </div>
        )
      }
    }
    cursor = match.index + matchText.length
  }
  appendPlainText(text.slice(cursor))
  return <div className="space-y-2">{elements}</div>
}

function DocumentIcon({ className = 'h-5 w-5' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M7 3.75h7l3.25 3.25V20.25H7V3.75Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M14 3.75V7h3.25M9.5 11.5h5.25M9.5 14.5h5.25M9.5 17.5h3.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  )
}

function ImageIcon({ className = 'h-5 w-5' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="3.5"
        y="4.5"
        width="17"
        height="15"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <circle cx="8.5" cy="9.5" r="1.5" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="m5.5 17 4.25-4.25 3 3 2.25-2.25 3.5 3.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function FolderIcon({ className = 'h-5 w-5' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3.5 7.5v10A2.5 2.5 0 0 0 6 20h12a2.5 2.5 0 0 0 2.5-2.5v-7A2.5 2.5 0 0 0 18 8h-6l-2-2H6A2.5 2.5 0 0 0 3.5 8.5v-1Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function CpuIcon({ className = 'h-5 w-5' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.7" />
      <rect x="9" y="9" width="6" height="6" rx="1" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  )
}

function CopyIcon({ className = 'h-4 w-4' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="8" y="8" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  )
}

function DownloadIcon({ className = 'h-4 w-4' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3v12m0 0 4.5-4.5M12 15l-4.5-4.5M4.5 20h15"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function TrashIcon({ className = 'h-4 w-4' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4 7h16M9 7V4.5h6V7m3 0-1 13H7L6 7m4 4v5m4-5v5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function PlayIcon({ className = 'h-5 w-5' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="m8.5 5.5 9 6.5-9 6.5v-13Z" fill="currentColor" />
    </svg>
  )
}

function CheckIcon({ className = 'h-4 w-4' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="m5 12.5 4.25 4.25L19 7"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function Spinner({ className = 'h-4 w-4' }: { className?: string }): React.JSX.Element {
  return (
    <svg className={`${className} animate-spin`} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3" opacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  )
}

const DEFAULT_OCR_PROMPT = 'Multi page parsing.'

function App(): React.JSX.Element {
  const [pythonStatus, setPythonStatus] = useState<PythonStatus>()
  const [dependenciesStatus, setDependenciesStatus] = useState<PythonDependenciesStatus>()
  const [entryStatus, setEntryStatus] = useState<PythonEntryStatus>()
  const [runtimeWorking, setRuntimeWorking] = useState(false)
  const [runtimeNotice, setRuntimeNotice] = useState('')

  const [models, setModels] = useState<SupportedModel[]>([])
  const [modelStatuses, setModelStatuses] = useState<Record<string, ModelStatus>>({})
  const [modelProgress, setModelProgress] = useState<ModelProgressEvent>()
  const [modelWorking, setModelWorking] = useState(false)
  const [selectedModelRepo, setSelectedModelRepo] = useState('')
  const [removingModel, setRemovingModel] = useState('')

  const [selectedFiles, setSelectedFiles] = useState<string[]>([])
  const [selectingFiles, setSelectingFiles] = useState(false)
  const [prompt, setPrompt] = useState(DEFAULT_OCR_PROMPT)
  const [maxTokens, setMaxTokens] = useState(8192)

  const [ocrRunning, setOcrRunning] = useState(false)
  const [ocrText, setOcrText] = useState('')
  const [ocrError, setOcrError] = useState('')
  const [ocrMeta, setOcrMeta] = useState('')
  const [copied, setCopied] = useState(false)
  const [savedNotice, setSavedNotice] = useState('')
  const [appLogs, setAppLogs] = useState('')
  const [appLogPath, setAppLogPath] = useState('')
  const [logsWorking, setLogsWorking] = useState(false)
  const [ocrBlocks, setOcrBlocks] = useState<OCRBlock[]>([])
  const [ocrPreviews, setOcrPreviews] = useState<OCRPreview[]>([])
  const [selectedPreviewPage, setSelectedPreviewPage] = useState(1)
  const [selectedBlockId, setSelectedBlockId] = useState('')
  const [sourcePreviews, setSourcePreviews] = useState<SourcePreview[]>([])
  const [selectedSourceIndex, setSelectedSourceIndex] = useState(0)
  const sourcePreviewRequestRef = useRef(0)
  const [resultView, setResultView] = useState<'text' | 'preview'>('preview')

  useEffect(() => {
    let active = true

    void window.api
      .getPythonStatus()
      .then((nextStatus) => {
        if (active) setPythonStatus(nextStatus as PythonStatus)
      })
      .catch((error: unknown) => {
        if (active) {
          setPythonStatus({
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
      .then((nextStatus) => {
        if (active) setDependenciesStatus(nextStatus as PythonDependenciesStatus)
      })
      .catch(() => undefined)

    void window.api
      .getPythonEntryStatus()
      .then((nextStatus) => {
        if (active) setEntryStatus(nextStatus as PythonEntryStatus)
      })
      .catch(() => undefined)

    void window.api
      .getAppLogs(200)
      .then((logs) => {
        if (active) setAppLogs(typeof logs === 'string' ? logs : '')
      })
      .catch(() => undefined)

    void window.api
      .getAppLogPath()
      .then((path) => {
        if (active) setAppLogPath(typeof path === 'string' ? path : '')
      })
      .catch(() => undefined)

    const unsubscribePythonStatus = window.api.onPythonStatus((nextStatus) => {
      setPythonStatus(nextStatus as PythonStatus)
    })
    const unsubscribePythonDependencies = window.api.onPythonDependenciesStatus((nextStatus) => {
      setDependenciesStatus(nextStatus as PythonDependenciesStatus)
    })
    const unsubscribeEntryStatus = window.api.onPythonEntryStatus((nextStatus) => {
      setEntryStatus(nextStatus as PythonEntryStatus)
    })
    const unsubscribeModelProgress = window.api.onModelProgress((nextProgress) => {
      setModelProgress(nextProgress as ModelProgressEvent)
    })

    void window.api
      .listModels()
      .then((list) => {
        const items = (list as SupportedModel[]) ?? []
        if (!active) return
        setModels(items)

        for (const item of items) {
          for (const quantization of item.quantizations) {
            void window.api
              .getModelStatus(quantization.repo)
              .then((nextStatus) => {
                if (!active) return
                setModelStatuses((previous) => ({
                  ...previous,
                  [quantization.repo]: nextStatus as ModelStatus
                }))
              })
              .catch(() => undefined)
          }
        }

        if (items.length > 0) {
          setSelectedModelRepo((previous) => {
            if (previous) return previous
            const first = items[0]
            return getQuantizationRepo(first, getDefaultQuantizationId(first))
          })
        }
      })
      .catch(() => undefined)

    return () => {
      active = false
      unsubscribePythonStatus()
      unsubscribePythonDependencies()
      unsubscribeEntryStatus()
      unsubscribeModelProgress()
    }
  }, [])

  const modelOptions = useMemo(
    () =>
      models.flatMap((model) =>
        model.quantizations.map((quantization) => ({
          repo: quantization.repo,
          label: `${model.name} · ${quantization.label}`,
          description: model.description,
          license: model.license
        }))
      ),
    [models]
  )

  const selectedModel = modelOptions.find((item) => item.repo === selectedModelRepo)
  const selectedModelStatus = selectedModelRepo ? modelStatuses[selectedModelRepo] : undefined
  const modelReady = selectedModelStatus?.ok === true
  const runtimeReady = pythonStatus?.ok === true && dependenciesStatus?.ok === true

  const runtimeStatusText = runtimeReady
    ? 'Runtime ready'
    : pythonStatus?.state === 'unsupported'
      ? 'Unsupported platform'
      : pythonStatus?.state === 'invalid'
        ? 'Runtime needs repair'
        : 'Preparing runtime'

  async function ensureRuntime(force = false): Promise<void> {
    setRuntimeWorking(true)
    setRuntimeNotice('')
    try {
      const nextStatus = force ? await window.api.repairPython() : await window.api.ensurePython()
      setPythonStatus(nextStatus as PythonStatus)

      const nextDependencies = await window.api.getPythonDependenciesStatus()
      setDependenciesStatus(nextDependencies as PythonDependenciesStatus)
      setRuntimeNotice(force ? 'Runtime repaired.' : 'Runtime is ready.')
    } catch (error) {
      setRuntimeNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setRuntimeWorking(false)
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
    if (!id) return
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
    if (!id) return
    setRemovingModel(id)
    try {
      await window.api.removeModel(id)
      setModelStatuses((previous) => ({
        ...previous,
        [id]: emptyModelStatus(id)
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
      setRemovingModel('')
    }
  }

  async function selectFiles(): Promise<void> {
    setSelectingFiles(true)
    try {
      const response = (await window.api.selectInputFiles()) as SelectFilesResponse
      if (!response.canceled) {
        const nextFiles = Array.from(new Set([...selectedFiles, ...(response.paths ?? [])]))
        const previewRequestId = ++sourcePreviewRequestRef.current
        setSelectedFiles(nextFiles)
        setOcrError('')
        setOcrText('')
        setOcrBlocks([])
        setOcrPreviews([])
        setOcrMeta('')
        setSavedNotice('')
        setSelectedPreviewPage(1)
        setSelectedBlockId('')
        setSelectedSourceIndex(0)
        setSourcePreviews([])
        setResultView('preview')

        void Promise.all(
          nextFiles.map(async (filePath): Promise<SourcePreview> => {
            try {
              const preview = (await window.api.readInputFilePreview(
                filePath
              )) as SourcePreviewResponse
              if (!preview.ok) {
                return {
                  filePath,
                  mimeType: '',
                  error: preview.error || 'Preview unavailable.'
                }
              }
              return {
                filePath: preview.filePath || filePath,
                mimeType: preview.mimeType || '',
                previewUrl: preview.previewUrl
              }
            } catch (error) {
              return {
                filePath,
                mimeType: '',
                error: error instanceof Error ? error.message : String(error)
              }
            }
          })
        ).then((previews) => {
          if (previewRequestId !== sourcePreviewRequestRef.current) return
          setSourcePreviews(previews)
          const previewError = previews.find((preview) => preview.error)?.error
          if (previewError) setOcrError(previewError)
        })
      }
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    } finally {
      setSelectingFiles(false)
    }
  }

  function removeFile(filePath: string): void {
    sourcePreviewRequestRef.current += 1
    setSelectedFiles((previous) => previous.filter((item) => item !== filePath))
    setSourcePreviews((previous) => previous.filter((item) => item.filePath !== filePath))
    setSelectedSourceIndex(0)
    setOcrText('')
    setOcrBlocks([])
    setOcrPreviews([])
    setOcrMeta('')
    setSavedNotice('')
    setSelectedBlockId('')
    setResultView('preview')
  }

  function clearFiles(): void {
    sourcePreviewRequestRef.current += 1
    setSelectedFiles([])
    setSourcePreviews([])
    setSelectedSourceIndex(0)
    setOcrText('')
    setOcrBlocks([])
    setOcrPreviews([])
    setOcrMeta('')
    setSavedNotice('')
    setOcrError('')
    setSelectedBlockId('')
    setResultView('preview')
  }

  async function runOCR(): Promise<void> {
    if (selectedFiles.length === 0) {
      setOcrError('Please select at least one image or PDF.')
      return
    }
    if (!runtimeReady) {
      setOcrError('The local runtime is not ready. Check the runtime status below.')
      return
    }
    if (!selectedModelStatus?.ok || !selectedModelStatus.rootDir) {
      setOcrError('Please download and select an OCR model first.')
      return
    }

    setOcrRunning(true)
    setOcrError('')
    setOcrMeta('')
    setSavedNotice('')
    setOcrText('')
    setOcrBlocks([])
    setOcrPreviews([])
    setSelectedPreviewPage(1)
    setSelectedBlockId('')
    setResultView('preview')
    const startedAt = Date.now()

    try {
      let status = entryStatus
      if (!status?.running) {
        status = (await window.api.startPythonEntry([])) as PythonEntryStatus
        setEntryStatus(status)
      }
      if (!status.running) {
        throw new Error(status.message || 'The OCR runtime could not start.')
      }

      const response = (await window.api.runLocalOCR(
        selectedModelStatus.rootDir,
        selectedFiles,
        prompt.trim() || undefined,
        maxTokens,
        0
      )) as OCRResponse

      if (!response.ok) {
        throw new Error(response.error || 'OCR failed.')
      }

      const text =
        typeof response.result?.text === 'string'
          ? response.result.text
          : typeof response.result?.result?.text === 'string'
            ? response.result.result.text
            : ''

      setOcrText(text)
      setOcrBlocks(response.result?.result?.blocks ?? [])
      setOcrPreviews(response.result?.result?.previews ?? [])
      setSelectedPreviewPage(1)
      setSelectedBlockId('')
      setResultView('preview')
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
      setOcrMeta(
        `${selectedFiles.length} ${selectedFiles.length === 1 ? 'file' : 'files'} · ${elapsed}s`
      )
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    } finally {
      setOcrRunning(false)
    }
  }

  async function copyResult(): Promise<void> {
    if (!ocrText) return
    try {
      await navigator.clipboard.writeText(ocrText)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    }
  }

  async function copyBlock(block: OCRBlock): Promise<void> {
    if (!block.text) return
    setSelectedBlockId(block.id)
    try {
      await navigator.clipboard.writeText(block.text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    }
  }

  async function saveResult(): Promise<void> {
    if (!ocrText) return
    try {
      const response = (await window.api.saveTextFile(
        ocrText,
        'ocr-result.txt'
      )) as SaveTextResponse
      if (!response.canceled) {
        setSavedNotice(response.filePath ? `Saved to ${fileName(response.filePath)}` : 'Saved.')
      }
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    }
  }

  async function refreshLogs(): Promise<void> {
    setLogsWorking(true)
    try {
      const [logs, path] = await Promise.all([
        window.api.getAppLogs(300),
        window.api.getAppLogPath()
      ])
      setAppLogs(typeof logs === 'string' ? logs : '')
      setAppLogPath(typeof path === 'string' ? path : '')
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    } finally {
      setLogsWorking(false)
    }
  }

  async function openLog(): Promise<void> {
    try {
      await window.api.openAppLog()
      await refreshLogs()
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    }
  }

  async function clearLogs(): Promise<void> {
    setLogsWorking(true)
    try {
      await window.api.clearAppLogs()
      await refreshLogs()
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    } finally {
      setLogsWorking(false)
    }
  }

  return (
    <div className="h-screen min-h-[640px] overflow-hidden bg-[#f1f3f6] text-slate-900">
      <header className="flex h-16 items-center justify-between border-b border-slate-200 bg-white px-6">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-950 text-white shadow-sm">
            <DocumentIcon className="h-5 w-5" />
          </div>
          <div>
            <div className="text-[15px] font-semibold tracking-tight">OCR1</div>
            <div className="text-xs text-slate-500">Offline document recognition</div>
          </div>
        </div>
        <div className="flex items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-600">
          <span
            className={`h-2 w-2 rounded-full ${runtimeReady ? 'bg-emerald-500' : 'bg-amber-400'}`}
          />
          {runtimeStatusText}
        </div>
      </header>

      <main className="grid h-[calc(100vh-64px)] grid-cols-[360px_minmax(0,1fr)]">
        <aside className="overflow-y-auto border-r border-slate-200 bg-white px-5 py-5">
          <section>
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold">Source</h2>
                <p className="mt-0.5 text-xs text-slate-500">Images or PDF documents</p>
              </div>
              {selectedFiles.length > 0 && (
                <button
                  type="button"
                  onClick={clearFiles}
                  className="text-xs font-medium text-slate-500 hover:text-slate-800"
                >
                  Clear
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => void selectFiles()}
              disabled={selectingFiles}
              className="group flex w-full items-center justify-between rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-left transition hover:border-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600">
                  {selectingFiles ? <Spinner /> : <FolderIcon />}
                </div>
                <div>
                  <div className="text-sm font-medium">
                    {selectingFiles ? 'Opening files...' : 'Choose files'}
                  </div>
                  <div className="mt-0.5 text-xs text-slate-500">PNG, JPG, TIFF, WebP or PDF</div>
                </div>
              </div>
              <span className="text-slate-400 transition group-hover:text-slate-700">＋</span>
            </button>

            {selectedFiles.length > 0 && (
              <div className="mt-3 space-y-2">
                {selectedFiles.map((filePath) => (
                  <div
                    key={filePath}
                    className="flex items-center gap-3 rounded-xl border border-slate-200 px-3 py-2.5"
                  >
                    <div
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                        isPdf(filePath) ? 'bg-red-50 text-red-600' : 'bg-sky-50 text-sky-600'
                      }`}
                    >
                      {isPdf(filePath) ? (
                        <DocumentIcon className="h-5 w-5" />
                      ) : (
                        <ImageIcon className="h-5 w-5" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{fileName(filePath)}</p>
                      <p className="mt-0.5 text-xs uppercase tracking-wide text-slate-400">
                        {isPdf(filePath) ? 'PDF document' : 'Image'}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove ${fileName(filePath)}`}
                      onClick={() => removeFile(filePath)}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                    >
                      <TrashIcon />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <div className="my-5 h-px bg-slate-100" />

          <section>
            <div className="mb-3">
              <h2 className="text-sm font-semibold">Model</h2>
              <p className="mt-0.5 text-xs text-slate-500">Choose a local OCR model</p>
            </div>

            <div className="relative">
              <CpuIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <select
                value={selectedModelRepo}
                onChange={(event) => setSelectedModelRepo(event.target.value)}
                disabled={modelOptions.length === 0}
                className="h-11 w-full appearance-none rounded-xl border border-slate-200 bg-white pl-9 pr-9 text-sm font-medium text-slate-800 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-100 disabled:opacity-60"
              >
                {modelOptions.length === 0 && <option value="">Loading models...</option>}
                {modelOptions.map((option) => (
                  <option key={option.repo} value={option.repo}>
                    {option.label}
                  </option>
                ))}
              </select>
              <svg
                className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                viewBox="0 0 20 20"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="m6 8 4 4 4-4"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>

            {selectedModel && (
              <div className="mt-3 rounded-xl border border-slate-200 px-3 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs text-slate-500">{selectedModel.description}</p>
                    <p className="mt-1 truncate text-[11px] text-slate-400">{selectedModel.repo}</p>
                  </div>
                  <span
                    className={`mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full ${
                      modelReady ? 'bg-emerald-500' : 'bg-amber-400'
                    }`}
                  />
                </div>

                <div className="mt-3 flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-slate-600">
                    {modelReady
                      ? `${formatBytes(selectedModelStatus?.totalBytes) || 'Downloaded'}`
                      : selectedModelStatus?.state === 'invalid'
                        ? 'Needs repair'
                        : 'Not downloaded'}
                  </div>
                  <div className="flex items-center gap-2">
                    {modelReady && (
                      <button
                        type="button"
                        onClick={() => void removeModel(selectedModelRepo)}
                        disabled={removingModel === selectedModelRepo || modelWorking}
                        className="rounded-lg px-2 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                      >
                        {removingModel === selectedModelRepo ? 'Removing...' : 'Remove'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void downloadModel(selectedModelRepo)}
                      disabled={modelWorking}
                      className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {modelWorking && modelProgress?.modelId === selectedModelRepo
                        ? 'Working...'
                        : modelReady
                          ? 'Recheck'
                          : 'Download'}
                    </button>
                  </div>
                </div>

                {modelProgress?.modelId === selectedModelRepo && modelProgress.message && (
                  <div className="mt-3">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500">
                      <span className="truncate">{modelProgress.message}</span>
                      {modelProgress.percent !== undefined && <span>{modelProgress.percent}%</span>}
                    </div>
                    {modelProgress.percent !== undefined && (
                      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-100">
                        <div
                          className="h-full rounded-full bg-slate-800 transition-all"
                          style={{ width: `${modelProgress.percent}%` }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>

          <div className="my-5 h-px bg-slate-100" />

          <section>
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold">Options</h2>
                <p className="mt-0.5 text-xs text-slate-500">OCR instructions</p>
              </div>
              {prompt !== DEFAULT_OCR_PROMPT && (
                <button
                  type="button"
                  onClick={() => setPrompt(DEFAULT_OCR_PROMPT)}
                  className="text-xs font-medium text-slate-500 hover:text-slate-800"
                >
                  Restore default
                </button>
              )}
            </div>
            <textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              rows={4}
              className="w-full resize-none rounded-xl border border-slate-200 px-3 py-2.5 text-xs leading-5 text-slate-700 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-100"
            />
            <div className="mt-3 flex items-center justify-between">
              <label className="text-xs font-medium text-slate-600" htmlFor="max-tokens">
                Max output
              </label>
              <select
                id="max-tokens"
                value={maxTokens}
                onChange={(event) => setMaxTokens(Number(event.target.value))}
                className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 outline-none focus:border-slate-400"
              >
                <option value={2048}>2K tokens</option>
                <option value={4096}>4K tokens</option>
                <option value={8192}>8K tokens</option>
                <option value={16384}>16K tokens</option>
              </select>
            </div>
          </section>

          <button
            type="button"
            onClick={() => void runOCR()}
            disabled={ocrRunning || selectedFiles.length === 0 || !modelReady}
            className="mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-slate-950 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-500"
          >
            {ocrRunning ? (
              <>
                <Spinner />
                Running OCR...
              </>
            ) : (
              <>
                <PlayIcon className="h-4 w-4" />
                Run OCR
              </>
            )}
          </button>

          {ocrError && (
            <div className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-xs leading-5 text-red-700">
              {ocrError}
            </div>
          )}

          <details className="mt-5 rounded-xl border border-slate-200 px-3 py-2.5">
            <summary className="cursor-pointer text-xs font-medium text-slate-600">
              Runtime setup
            </summary>
            <div className="mt-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-500">Python</span>
                <span className={pythonStatus?.ok ? 'text-emerald-600' : 'text-amber-600'}>
                  {pythonStatus?.ok ? 'Ready' : (pythonStatus?.state ?? 'Checking')}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-500">Dependencies</span>
                <span className={dependenciesStatus?.ok ? 'text-emerald-600' : 'text-amber-600'}>
                  {dependenciesStatus?.ok ? 'Ready' : (dependenciesStatus?.state ?? 'Checking')}
                </span>
              </div>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={() => void ensureRuntime(false)}
                  disabled={runtimeWorking}
                  className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                >
                  {runtimeWorking ? 'Working...' : 'Check'}
                </button>
                <button
                  type="button"
                  onClick={() => void ensureRuntime(true)}
                  disabled={runtimeWorking}
                  className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                >
                  Repair
                </button>
              </div>
              {runtimeNotice && (
                <p className="break-words pt-1 text-[11px] leading-4 text-slate-500">
                  {runtimeNotice}
                </p>
              )}
              <div className="mt-3 border-t border-slate-100 pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-600">Application logs</span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => void refreshLogs()}
                      disabled={logsWorking}
                      className="rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                    >
                      Refresh
                    </button>
                    <button
                      type="button"
                      onClick={() => void openLog()}
                      disabled={!appLogPath}
                      className="rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                    >
                      Open
                    </button>
                    <button
                      type="button"
                      onClick={() => void clearLogs()}
                      disabled={logsWorking}
                      className="rounded-lg px-2 py-1 text-[11px] font-medium text-red-500 hover:bg-red-50 disabled:opacity-50"
                    >
                      Clear
                    </button>
                  </div>
                </div>
                <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-950 px-3 py-2 font-mono text-[10px] leading-4 text-slate-300">
                  {appLogs || 'No log entries yet.'}
                </pre>
              </div>
            </div>
          </details>
        </aside>

        <section className="flex min-h-0 flex-col px-6 py-5">
          <div className="flex h-10 shrink-0 items-center justify-between">
            <div>
              <h1 className="text-base font-semibold">OCR result</h1>
              {ocrMeta ? (
                <p className="mt-0.5 text-xs text-slate-500">{ocrMeta}</p>
              ) : (
                <p className="mt-0.5 text-xs text-slate-500">Recognized text will appear here</p>
              )}
            </div>
            <div className="flex items-center gap-2">
              {savedNotice && <span className="mr-1 text-xs text-emerald-600">{savedNotice}</span>}
              {(ocrText || selectedFiles.length > 0) && (
                <div className="flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                  <button
                    type="button"
                    onClick={() => setResultView('text')}
                    disabled={!ocrText}
                    className={`h-8 rounded-md px-3 text-xs font-medium transition ${
                      resultView === 'text'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-500 hover:text-slate-800'
                    } disabled:cursor-not-allowed disabled:opacity-40`}
                  >
                    Text
                  </button>
                  <button
                    type="button"
                    onClick={() => setResultView('preview')}
                    disabled={ocrPreviews.length === 0 && sourcePreviews.length === 0}
                    className={`h-8 rounded-md px-3 text-xs font-medium transition ${
                      resultView === 'preview'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-500 hover:text-slate-800'
                    } disabled:cursor-not-allowed disabled:opacity-40`}
                  >
                    Preview
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={() => void copyResult()}
                disabled={!ocrText}
                className="flex h-9 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:border-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {copied ? <CheckIcon /> : <CopyIcon />}
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                onClick={() => void saveResult()}
                disabled={!ocrText}
                className="flex h-9 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:border-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <DownloadIcon />
                Save
              </button>
            </div>
          </div>

          <div className="relative mt-4 flex-1 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            {ocrText || ocrPreviews.length > 0 ? (
              resultView === 'text' ? (
                <div className="h-full overflow-auto bg-white px-6 py-5">
                  {ocrText ? (
                    renderRichOCRText(ocrText)
                  ) : (
                    <p className="text-sm text-slate-400">No rendered text.</p>
                  )}
                </div>
              ) : (
                <div className="flex min-h-0 flex-col bg-slate-50">
                  {ocrPreviews.length > 0 && (
                    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-slate-200 px-3">
                      <span className="text-xs font-medium text-slate-500">Page</span>
                      <select
                        value={selectedPreviewPage}
                        onChange={(event) => setSelectedPreviewPage(Number(event.target.value))}
                        className="h-8 rounded-lg border border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 outline-none"
                      >
                        {ocrPreviews.map((preview) => (
                          <option key={preview.page} value={preview.page}>
                            {preview.page}
                          </option>
                        ))}
                      </select>
                      {ocrPreviews.length > 1 && (
                        <span className="ml-auto text-xs text-slate-400">
                          {ocrPreviews.length} pages
                        </span>
                      )}
                    </div>
                  )}
                  <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
                    {ocrPreviews.find((preview) => preview.page === selectedPreviewPage)
                      ?.previewUrl ? (
                      <div className="relative max-h-full max-w-full overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
                        <img
                          src={
                            ocrPreviews.find((preview) => preview.page === selectedPreviewPage)
                              ?.previewUrl
                          }
                          alt={`OCR page ${selectedPreviewPage}`}
                          className="block max-h-[calc(100vh-210px)] max-w-full object-contain"
                        />
                        {ocrBlocks
                          .filter((block) => block.page === selectedPreviewPage)
                          .map((block) => (
                            <button
                              key={block.id}
                              type="button"
                              title={[
                                formatOCRLabel(block.label),
                                block.level ? `Level ${block.level}` : '',
                                block.text
                              ]
                                .filter(Boolean)
                                .join(' - ')}
                              aria-label={`Copy ${formatOCRLabel(block.label)} text: ${block.text}`}
                              onClick={() => void copyBlock(block)}
                              className={`absolute cursor-pointer border-2 transition ${
                                selectedBlockId === block.id
                                  ? 'border-emerald-500 bg-emerald-400/25'
                                  : baseOCRLabel(block.label) === 'title'
                                    ? 'border-violet-600/90 bg-violet-400/10 hover:bg-violet-400/20'
                                    : baseOCRLabel(block.label) === 'table'
                                      ? 'border-emerald-600/90 bg-emerald-400/10 hover:bg-emerald-400/20'
                                      : baseOCRLabel(block.label) === 'equation' ||
                                          baseOCRLabel(block.label) === 'formula'
                                        ? 'border-amber-600/90 bg-amber-400/10 hover:bg-amber-400/20'
                                        : baseOCRLabel(block.label) === 'image' ||
                                            baseOCRLabel(block.label) === 'figure' ||
                                            baseOCRLabel(block.label) === 'chart' ||
                                            baseOCRLabel(block.label) === 'seal'
                                          ? 'border-pink-600/90 bg-pink-400/10 hover:bg-pink-400/20'
                                          : baseOCRLabel(block.label) === 'header' ||
                                              baseOCRLabel(block.label) === 'footer' ||
                                              baseOCRLabel(block.label) === 'page_number'
                                            ? 'border-slate-500/90 bg-slate-400/10 hover:bg-slate-400/20'
                                            : 'border-sky-500/80 bg-sky-400/10 hover:border-sky-600 hover:bg-sky-400/20'
                              }`}
                              style={{
                                left: `${block.x}%`,
                                top: `${block.y}%`,
                                width: `${block.width}%`,
                                height: `${block.height}%`
                              }}
                            />
                          ))}
                      </div>
                    ) : (
                      <div className="text-center">
                        <ImageIcon className="mx-auto h-8 w-8 text-slate-300" />
                        <p className="mt-2 text-xs text-slate-400">Preview unavailable</p>
                      </div>
                    )}
                  </div>
                </div>
              )
            ) : sourcePreviews.length > 0 || selectedFiles.length > 0 ? (
              <div className="flex min-h-0 h-full flex-col bg-slate-50">
                {sourcePreviews.length > 1 && (
                  <div className="flex h-11 shrink-0 items-center gap-2 border-b border-slate-200 px-3">
                    <span className="text-xs font-medium text-slate-500">File</span>
                    <select
                      value={Math.min(selectedSourceIndex, sourcePreviews.length - 1)}
                      onChange={(event) => setSelectedSourceIndex(Number(event.target.value))}
                      className="h-8 min-w-0 max-w-[280px] rounded-lg border border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 outline-none"
                    >
                      {sourcePreviews.map((preview, index) => (
                        <option key={preview.filePath} value={index}>
                          {fileName(preview.filePath)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
                  {sourcePreviews[Math.min(selectedSourceIndex, sourcePreviews.length - 1)]
                    ?.previewUrl ? (
                    sourcePreviews[Math.min(selectedSourceIndex, sourcePreviews.length - 1)]
                      ?.mimeType === 'application/pdf' ? (
                      <div className="h-full w-full overflow-hidden rounded-lg border border-slate-200 bg-white">
                        <PDFViewer
                          key={
                            sourcePreviews[Math.min(selectedSourceIndex, sourcePreviews.length - 1)]
                              ?.filePath ?? 'pdf-preview'
                          }
                          previewUrl={
                            sourcePreviews[Math.min(selectedSourceIndex, sourcePreviews.length - 1)]
                              ?.previewUrl ?? ''
                          }
                          fileName={fileName(
                            sourcePreviews[Math.min(selectedSourceIndex, sourcePreviews.length - 1)]
                              ?.filePath ?? ''
                          )}
                        />
                      </div>
                    ) : (
                      <img
                        src={
                          sourcePreviews[Math.min(selectedSourceIndex, sourcePreviews.length - 1)]
                            ?.previewUrl
                        }
                        alt={fileName(
                          sourcePreviews[Math.min(selectedSourceIndex, sourcePreviews.length - 1)]
                            ?.filePath ?? ''
                        )}
                        className="block max-h-full max-w-full object-contain rounded-lg border border-slate-200 bg-white shadow-sm"
                      />
                    )
                  ) : (
                    <div className="text-center">
                      {ocrRunning ? (
                        <Spinner className="mx-auto h-6 w-6" />
                      ) : (
                        <ImageIcon className="mx-auto h-8 w-8 text-slate-300" />
                      )}
                      <p className="mt-2 text-xs text-slate-400">
                        {ocrRunning ? 'Recognizing text...' : 'Loading original file preview...'}
                      </p>
                    </div>
                  )}
                  {ocrRunning &&
                    sourcePreviews[Math.min(selectedSourceIndex, sourcePreviews.length - 1)]
                      ?.previewUrl && (
                      <div className="absolute bottom-6 left-1/2 -translate-x-1/2 rounded-full border border-slate-200 bg-white/95 px-3 py-1.5 shadow-sm">
                        <div className="flex items-center gap-2 text-xs font-medium text-slate-600">
                          <Spinner className="h-3.5 w-3.5" />
                          Recognizing text...
                        </div>
                      </div>
                    )}
                </div>
              </div>
            ) : ocrRunning ? (
              <div className="flex h-full items-center justify-center">
                <div className="text-center">
                  <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-slate-700">
                    <Spinner className="h-6 w-6" />
                  </div>
                  <p className="mt-3 text-sm font-medium text-slate-700">Recognizing text...</p>
                  <p className="mt-1 text-xs text-slate-400">
                    PDF pages are rendered locally before OCR
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center px-8 text-center">
                <div>
                  <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-slate-200 bg-slate-50 text-slate-400">
                    <DocumentIcon className="h-7 w-7" />
                  </div>
                  <p className="mt-4 text-sm font-semibold text-slate-700">No OCR result yet</p>
                  <p className="mt-1 text-xs leading-5 text-slate-400">
                    Choose an image or PDF, select a model, and run OCR.
                  </p>
                </div>
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  )
}

export default App
