import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'

// Custom APIs for renderer
const api = {
  getPythonStatus: () => ipcRenderer.invoke('python:get-status'),
  ensurePython: () => ipcRenderer.invoke('python:ensure'),
  repairPython: () => ipcRenderer.invoke('python:repair'),
  removePython: () => ipcRenderer.invoke('python:remove'),
  getPythonDependenciesStatus: () => ipcRenderer.invoke('python:get-dependencies-status'),
  ensurePythonDependencies: () => ipcRenderer.invoke('python:ensure-dependencies'),
  repairPythonDependencies: () => ipcRenderer.invoke('python:repair-dependencies'),
  removePythonDependencies: () => ipcRenderer.invoke('python:remove-dependencies'),
  runPython: (args: string[]) => ipcRenderer.invoke('python:run', args),
  invokePythonEntry: (request: Record<string, unknown>) =>
    ipcRenderer.invoke('python:invoke', request),
  loadLocalModel: (modelPath: string) => ipcRenderer.invoke('python:load-model', modelPath),
  runLocalOCR: (
    modelPath: string,
    imagePath: string | string[],
    prompt?: string,
    maxTokens?: number,
    temperature?: number
  ) =>
    ipcRenderer.invoke('python:run-ocr', {
      modelPath,
      imagePath,
      prompt,
      maxTokens,
      temperature
    }),
  readInputFilePreview: (filePath: string) => ipcRenderer.invoke('file:read-preview', filePath),
  selectInputFiles: () => ipcRenderer.invoke('dialog:select-input-files'),
  saveTextFile: (text: string, defaultName?: string) =>
    ipcRenderer.invoke('dialog:save-text', { text, defaultName }),
  getAppLogs: (lineLimit?: number) => ipcRenderer.invoke('app:get-logs', lineLimit),
  getAppLogPath: () => ipcRenderer.invoke('app:get-log-path'),
  openAppLog: () => ipcRenderer.invoke('app:open-log'),
  clearAppLogs: () => ipcRenderer.invoke('app:clear-logs'),
  startPythonEntry: (args: string[] = []) => ipcRenderer.invoke('python:start-entry', args),
  stopPythonEntry: () => ipcRenderer.invoke('python:stop-entry'),
  getPythonEntryStatus: () => ipcRenderer.invoke('python:get-entry-status'),
  onPythonStatus: (callback: (status: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: unknown): void => callback(status)
    ipcRenderer.on('python:status', listener)
    return () => ipcRenderer.removeListener('python:status', listener)
  },
  onPythonProgress: (callback: (progress: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: unknown): void =>
      callback(progress)
    ipcRenderer.on('python:progress', listener)
    return () => ipcRenderer.removeListener('python:progress', listener)
  },
  onPythonDependenciesStatus: (callback: (status: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: unknown): void => callback(status)
    ipcRenderer.on('python:dependencies-status', listener)
    return () => ipcRenderer.removeListener('python:dependencies-status', listener)
  },
  onPythonEntryStatus: (callback: (status: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: unknown): void => callback(status)
    ipcRenderer.on('python:entry-status', listener)
    return () => ipcRenderer.removeListener('python:entry-status', listener)
  },
  onPythonEntryOutput: (callback: (output: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, output: unknown): void => callback(output)
    ipcRenderer.on('python:entry-output', listener)
    return () => ipcRenderer.removeListener('python:entry-output', listener)
  },
  listModels: () => ipcRenderer.invoke('model:list'),
  getModelStatus: (modelId: string) => ipcRenderer.invoke('model:get-status', modelId),
  ensureModel: (modelId: string) => ipcRenderer.invoke('model:ensure', modelId),
  removeModel: (modelId: string) => ipcRenderer.invoke('model:remove', modelId),
  onModelProgress: (callback: (progress: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: unknown): void =>
      callback(progress)
    ipcRenderer.on('model:progress', listener)
    return () => ipcRenderer.removeListener('model:progress', listener)
  }
}

export type Api = typeof api

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
