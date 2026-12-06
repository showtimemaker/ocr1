import { ElectronAPI } from '@electron-toolkit/preload'
import type { Api } from './index'

export type PythonEnvironmentStatus = {
  ok: boolean
  exists: boolean
  healthy: boolean
  valid: boolean
  state: 'ready' | 'missing' | 'invalid'
  rootDir: string
  executable?: string
  message?: string
}

export type PythonEntryStatus = {
  running: boolean
  pid?: number
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  message: string
}

export type PythonEntryOutput = {
  stream: 'stdout' | 'stderr'
  text: string
}

export type SupportedModel = {
  name: string
  description: string
  license: string
  quantizations: {
    id: string
    label: string
    repo: string
  }[]
}

export type ModelProgress = {
  phase: 'listing' | 'downloading' | 'verifying'
  message: string
  percent?: number
}

export type ModelProgressEvent = ModelProgress & {
  modelId: string
}

export type ModelStatus = {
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

export type PythonInvokeRequest = Record<string, unknown>

export type PythonInvokeResult = {
  id?: string
  ok: boolean
  action?: string
  result?: unknown
  error?: string
}

declare global {
  interface Window {
    electron: ElectronAPI
    api: Api
  }
}
