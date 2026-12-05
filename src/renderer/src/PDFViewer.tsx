import React, { useEffect, useRef, useState } from 'react'
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type RenderTask
} from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

GlobalWorkerOptions.workerSrc = pdfWorkerUrl

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex < 0) {
    throw new Error('The PDF preview is not a valid data URL.')
  }

  const metadata = dataUrl.slice(0, commaIndex)
  if (!/;base64(?:;|$)/i.test(metadata)) {
    throw new Error('The PDF preview is not base64 encoded.')
  }

  const binary = atob(dataUrl.slice(commaIndex + 1))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

type PDFThumbnailProps = {
  document: PDFDocumentProxy
  pageNumber: number
  active: boolean
  onSelect: (pageNumber: number) => void
  register: (pageNumber: number, element: HTMLButtonElement | null) => void
}

function PDFThumbnail({
  document,
  pageNumber,
  active,
  onSelect,
  register
}: PDFThumbnailProps): React.JSX.Element {
  const hostRef = useRef<HTMLButtonElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [visible, setVisible] = useState(false)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    if (!('IntersectionObserver' in window)) {
      queueMicrotask(() => setVisible(true))
      return
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' }
    )
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return

    let cancelled = false
    let renderTask: RenderTask | undefined

    void (async () => {
      try {
        const page = await document.getPage(pageNumber)
        if (cancelled) return

        const baseViewport = page.getViewport({ scale: 1 })
        const thumbnailScale = Math.min(104 / baseViewport.width, 132 / baseViewport.height)
        const viewport = page.getViewport({ scale: thumbnailScale })
        const canvas = canvasRef.current
        if (!canvas) return

        const outputScale = Math.min(window.devicePixelRatio || 1, 2)
        canvas.width = Math.max(1, Math.floor(viewport.width * outputScale))
        canvas.height = Math.max(1, Math.floor(viewport.height * outputScale))
        canvas.style.width = `${viewport.width}px`
        canvas.style.height = `${viewport.height}px`

        const context = canvas.getContext('2d', { alpha: false })
        if (!context) return

        renderTask = page.render({
          canvas,
          canvasContext: context,
          viewport,
          transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
          background: 'rgb(255, 255, 255)'
        })
        await renderTask.promise
        if (!cancelled) setReady(true)
      } catch {
        if (!cancelled) setReady(false)
      }
    })()

    return () => {
      cancelled = true
      renderTask?.cancel()
    }
  }, [document, pageNumber, visible])

  return (
    <button
      ref={(element) => {
        hostRef.current = element
        register(pageNumber, element)
      }}
      type="button"
      onClick={() => onSelect(pageNumber)}
      className={`flex w-full flex-col items-center rounded-lg border px-1.5 py-2 transition ${
        active
          ? 'border-sky-500 bg-sky-50 shadow-sm'
          : 'border-transparent bg-white hover:border-slate-300'
      }`}
      aria-label={`Go to PDF page ${pageNumber}`}
      aria-current={active ? 'page' : undefined}
    >
      <div className="flex h-[132px] w-[104px] items-center justify-center overflow-hidden">
        {!ready && <div className="h-16 w-12 rounded border border-slate-200 bg-slate-100" />}
        <canvas
          ref={canvasRef}
          className={`block max-h-[132px] max-w-[104px] rounded-sm border border-slate-200 bg-white shadow-sm ${
            ready ? 'visible' : 'hidden'
          }`}
        />
      </div>
      <span
        className={`mt-1 text-[11px] font-medium ${active ? 'text-sky-700' : 'text-slate-500'}`}
      >
        {pageNumber}
      </span>
    </button>
  )
}

type PDFViewerProps = {
  previewUrl: string
  fileName?: string
}

export function PDFViewer({
  previewUrl,
  fileName = 'PDF document'
}: PDFViewerProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const thumbnailRefs = useRef<Record<number, HTMLButtonElement | null>>({})
  const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [currentPage, setCurrentPage] = useState(1)
  const [scale, setScale] = useState(1)
  const [loading, setLoading] = useState(true)
  const [pageLoading, setPageLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true

    let bytes: Uint8Array
    try {
      bytes = dataUrlToBytes(previewUrl)
    } catch (caught) {
      queueMicrotask(() => {
        setError(caught instanceof Error ? caught.message : String(caught))
        setLoading(false)
      })
      return
    }

    const loadingTask = getDocument({ data: bytes })

    void loadingTask.promise
      .then((document) => {
        if (!active) {
          return
        }
        setPdfDocument(document)
        setNumPages(document.numPages)
        setLoading(false)
      })
      .catch((caught: unknown) => {
        if (!active) return
        const message = caught instanceof Error ? caught.message : String(caught)
        setError(message || 'The PDF could not be opened.')
        setLoading(false)
      })

    return () => {
      active = false
      void loadingTask.destroy()
    }
  }, [previewUrl])

  useEffect(() => {
    if (!pdfDocument) return
    const thumbnail = thumbnailRefs.current[currentPage]
    thumbnail?.scrollIntoView({ block: 'nearest' })
  }, [currentPage, pdfDocument])

  useEffect(() => {
    if (!pdfDocument) return

    const canvas = canvasRef.current
    if (!canvas) return

    let active = true
    let renderTask: RenderTask | undefined
    queueMicrotask(() => {
      if (active) {
        setPageLoading(true)
        setError('')
      }
    })

    void (async () => {
      try {
        const page = await pdfDocument.getPage(currentPage)
        if (!active) return

        const viewport = page.getViewport({ scale })
        const outputScale = Math.min(window.devicePixelRatio || 1, 2)
        canvas.width = Math.max(1, Math.floor(viewport.width * outputScale))
        canvas.height = Math.max(1, Math.floor(viewport.height * outputScale))
        canvas.style.width = `${viewport.width}px`
        canvas.style.height = `${viewport.height}px`

        const context = canvas.getContext('2d', { alpha: false })
        if (!context) {
          throw new Error('The PDF canvas could not be initialized.')
        }

        renderTask = page.render({
          canvas,
          canvasContext: context,
          viewport,
          transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
          background: 'rgb(255, 255, 255)'
        })
        await renderTask.promise
        if (active) setPageLoading(false)
      } catch (caught) {
        if (!active) return
        const message = caught instanceof Error ? caught.message : String(caught)
        if (!/cancel/i.test(message)) {
          setError(message || 'The PDF page could not be rendered.')
        }
        setPageLoading(false)
      }
    })()

    return () => {
      active = false
      renderTask?.cancel()
    }
  }, [pdfDocument, currentPage, scale])

  function changePage(pageNumber: number): void {
    if (numPages < 1) return
    setCurrentPage(Math.max(1, Math.min(numPages, Math.floor(pageNumber))))
  }

  function changeScale(nextScale: number): void {
    setScale(Math.max(0.25, Math.min(3, nextScale)))
  }

  async function fitToPage(): Promise<void> {
    if (!pdfDocument || !scrollerRef.current) return
    try {
      const page = await pdfDocument.getPage(currentPage)
      const baseViewport = page.getViewport({ scale: 1 })
      const availableWidth = Math.max(200, scrollerRef.current.clientWidth - 48)
      const availableHeight = Math.max(200, scrollerRef.current.clientHeight - 48)
      const nextScale = Math.min(
        availableWidth / baseViewport.width,
        availableHeight / baseViewport.height
      )
      changeScale(nextScale)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-slate-50">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3">
        <span
          className="max-w-[180px] truncate text-xs font-medium text-slate-500"
          title={fileName}
        >
          {fileName}
        </span>

        {pdfDocument && (
          <>
            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                onClick={() => changePage(currentPage - 1)}
                disabled={currentPage <= 1}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 hover:border-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="Previous PDF page"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path
                    d="m14.5 6-6 6 6 6"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <div className="flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-500">
                <span>Page</span>
                <input
                  type="number"
                  min={1}
                  max={numPages}
                  value={currentPage}
                  onChange={(event) => {
                    if (Number.isFinite(event.target.valueAsNumber)) {
                      changePage(event.target.valueAsNumber)
                    }
                  }}
                  className="h-6 w-10 rounded border border-slate-200 bg-slate-50 px-1 text-center text-xs font-medium text-slate-700 outline-none"
                />
                <span>/ {numPages}</span>
              </div>
              <button
                type="button"
                onClick={() => changePage(currentPage + 1)}
                disabled={currentPage >= numPages}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 hover:border-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="Next PDF page"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path
                    d="m9.5 6 6 6-6 6"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>

            <div className="ml-1 flex items-center rounded-lg border border-slate-200 bg-white p-0.5">
              <button
                type="button"
                onClick={() => changeScale(scale - 0.1)}
                disabled={scale <= 0.25}
                className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="Zoom out"
              >
                -
              </button>
              <span className="w-12 text-center text-[11px] font-medium text-slate-600">
                {Math.round(scale * 100)}%
              </span>
              <button
                type="button"
                onClick={() => changeScale(scale + 0.1)}
                disabled={scale >= 3}
                className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="Zoom in"
              >
                +
              </button>
              <button
                type="button"
                onClick={() => void fitToPage()}
                className="h-7 rounded-md px-2 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              >
                Fit
              </button>
            </div>
          </>
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        {loading ? (
          <div className="flex w-full items-center justify-center">
            <div className="text-center">
              <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-slate-300 border-t-slate-700" />
              <p className="mt-2 text-xs text-slate-400">Loading PDF...</p>
            </div>
          </div>
        ) : error ? (
          <div className="flex w-full items-center justify-center px-8 text-center">
            <div>
              <svg
                className="mx-auto h-8 w-8 text-slate-300"
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M7 3.75h7l3.25 3.25V20.25H7V3.75Z"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinejoin="round"
                />
                <path
                  d="M14 3.75V7h3.25"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <p className="mt-2 max-w-md text-xs leading-5 text-slate-500">{error}</p>
            </div>
          </div>
        ) : pdfDocument ? (
          <>
            <aside className="w-[132px] shrink-0 overflow-y-auto border-r border-slate-200 bg-slate-50 px-2 py-2">
              <div className="space-y-1.5">
                {Array.from({ length: numPages }, (_, index) => index + 1).map((pageNumber) => (
                  <PDFThumbnail
                    key={pageNumber}
                    document={pdfDocument}
                    pageNumber={pageNumber}
                    active={pageNumber === currentPage}
                    onSelect={changePage}
                    register={(number, element) => {
                      thumbnailRefs.current[number] = element
                    }}
                  />
                ))}
              </div>
            </aside>

            <div
              ref={scrollerRef}
              className="relative flex min-h-0 flex-1 items-start justify-center overflow-auto bg-slate-100 p-6"
            >
              <div className="relative shrink-0 rounded-lg border border-slate-200 bg-white shadow-sm">
                <canvas ref={canvasRef} className="block bg-white" />
                {pageLoading && (
                  <div className="absolute inset-0 flex items-center justify-center bg-white/60">
                    <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-slate-700" />
                  </div>
                )}
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  )
}
