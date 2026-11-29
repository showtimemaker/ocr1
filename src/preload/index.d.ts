import { ElectronAPI } from '@electron-toolkit/preload'
import type { Api } from './index'

export type PythonEnvironmentStatus = {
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

export type PythonEnvironmentProgress = {
  phase: 'checking' | 'downloading' | 'extracting' | 'verifying' | 'installing' | 'running'
  message: string
  percent?: number
}

export type PythonDependenciesStatus = {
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
  python: PythonEnvironmentStatus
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

declare global {
  interface Window {
    electron: ElectronAPI
    api: Api
  }
}
