import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { spawn, type ChildProcess } from 'node:child_process'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import {
  PYTHON_ENVIRONMENT_NAME,
  checkPythonEnvironment,
  ensurePythonEnvironment,
  removePythonEnvironment,
  runPythonEnvironment,
  type PythonEnvironmentEnsureResult
} from './python/environment'
import {
  checkPythonDependencies,
  ensurePythonDependencies,
  removePythonDependencies
} from './python/dependencies'
import {
  MODELS_DIR_NAME,
  checkModel,
  ensureModel,
  getSupportedModels,
  removeModel,
  validateModelId
} from './models'

let mainWindow: BrowserWindow | undefined
let managedPythonProcess: ChildProcess | undefined

interface PendingPythonRequest {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timeout: NodeJS.Timeout
}

const pendingPythonRequests = new Map<string, PendingPythonRequest>()
let pythonStdoutBuffer = ''
let pythonRequestCounter = 0

interface PythonEntryStatus {
  running: boolean
  pid?: number
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  message: string
}

function getManagedPythonRoot(): string {
  return join(app.getPath('userData'), 'python', PYTHON_ENVIRONMENT_NAME)
}

function getModelsRoot(): string {
  return join(app.getPath('userData'), MODELS_DIR_NAME)
}

function getPythonResourcesDir(): string {
  // In a packaged app, `resources/` is unpacked next to app.asar (asarUnpack).
  // The path inside the asar archive must never be used as a spawn cwd or as
  // the script path handed to Python — the kernel cannot traverse into the
  // archive, which surfaces as "spawn ENOTDIR".
  const appPath = app.getAppPath()
  const unpackedAppPath = appPath.endsWith('.asar') ? `${appPath}.unpacked` : appPath
  const candidates = [
    join(unpackedAppPath, 'resources', 'python'),
    join(process.resourcesPath, 'app.asar.unpacked', 'resources', 'python')
  ]

  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'main.py')) && existsSync(join(candidate, 'requirements.txt'))) {
      return candidate
    }
  }

  return join(unpackedAppPath, 'resources', 'python')
}

function getPythonEntryStatus(
  processStatus: ChildProcess | undefined = managedPythonProcess
): PythonEntryStatus {
  if (!processStatus || processStatus.exitCode !== null || processStatus.signalCode !== null) {
    return {
      running: false,
      exitCode: processStatus?.exitCode,
      signal: processStatus?.signalCode,
      message: 'Python entry is stopped.'
    }
  }
  return {
    running: true,
    pid: processStatus.pid,
    message: 'Python entry is running.'
  }
}

function rejectPendingPythonRequests(message: string): void {
  for (const [id, pending] of pendingPythonRequests) {
    clearTimeout(pending.timeout)
    pending.reject(new Error(message))
    pendingPythonRequests.delete(id)
  }
}

function handleManagedPythonStdout(chunk: Buffer): void {
  pythonStdoutBuffer += chunk.toString()
  let newlineIndex = pythonStdoutBuffer.indexOf('\n')

  while (newlineIndex >= 0) {
    const line = pythonStdoutBuffer.slice(0, newlineIndex).trim()
    pythonStdoutBuffer = pythonStdoutBuffer.slice(newlineIndex + 1)
    newlineIndex = pythonStdoutBuffer.indexOf('\n')

    if (!line) {
      continue
    }

    try {
      const payload = JSON.parse(line) as {
        id?: unknown
        event?: unknown
      }
      if (payload.id !== undefined && payload.id !== null) {
        const id = String(payload.id)
        const pending = pendingPythonRequests.get(id)
        if (pending) {
          clearTimeout(pending.timeout)
          pendingPythonRequests.delete(id)
          const result = payload as unknown
          if (
            typeof payload === 'object' &&
            payload !== null &&
            'ok' in payload &&
            (payload as { ok?: unknown }).ok === true
          ) {
            pending.resolve(result)
          } else {
            const error =
              'error' in payload && typeof (payload as { error?: unknown }).error === 'string'
                ? (payload as { error: string }).error
                : 'The Python entry returned an error.'
            pending.reject(new Error(error))
          }
          continue
        }
      }

      mainWindow?.webContents.send('python:entry-output', {
        stream: 'stdout',
        text: `${line}\n`
      })
    } catch {
      mainWindow?.webContents.send('python:entry-output', {
        stream: 'stdout',
        text: `${line}\n`
      })
    }
  }
}

async function invokeManagedPythonEntry(request: Record<string, unknown>): Promise<unknown> {
  if (
    !managedPythonProcess ||
    managedPythonProcess.exitCode !== null ||
    managedPythonProcess.signalCode !== null
  ) {
    await startManagedPythonEntry([])
  }

  const child = managedPythonProcess
  if (!child?.stdin) {
    throw new Error('The Python entry stdin is unavailable.')
  }
  const childStdin = child.stdin

  const id = `ocr1-${Date.now()}-${++pythonRequestCounter}`
  const payload = { ...request, id }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingPythonRequests.delete(id)
      reject(new Error('The Python entry request timed out.'))
    }, 30 * 60_000)
    pendingPythonRequests.set(id, { resolve, reject, timeout })

    try {
      childStdin.write(`${JSON.stringify(payload)}\n`, 'utf8')
    } catch (error) {
      clearTimeout(timeout)
      pendingPythonRequests.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

async function ensureManagedPython(force = false): Promise<PythonEnvironmentEnsureResult> {
  const result = await ensurePythonEnvironment(getManagedPythonRoot(), {
    force,
    onProgress: (progress) => {
      mainWindow?.webContents.send('python:progress', progress)
    }
  })
  mainWindow?.webContents.send('python:status', result)

  if (result.ok) {
    const pythonDirectory = getPythonResourcesDir()
    try {
      const dependencyStatus = await ensurePythonDependencies(
        getManagedPythonRoot(),
        join(pythonDirectory, 'requirements.txt'),
        {
          force,
          onProgress: (progress) => {
            mainWindow?.webContents.send('python:progress', progress)
          }
        }
      )
      mainWindow?.webContents.send('python:dependencies-status', dependencyStatus)
    } catch (error) {
      const status = await checkPythonDependencies(
        getManagedPythonRoot(),
        join(pythonDirectory, 'requirements.txt')
      )
      const message = error instanceof Error ? error.message : String(error)
      mainWindow?.webContents.send('python:dependencies-status', {
        ...status,
        ok: false,
        healthy: false,
        valid: false,
        state: 'invalid',
        message
      })
    }
  }

  return result
}

async function startManagedPythonEntry(args: string[] = []): Promise<PythonEntryStatus> {
  if (
    managedPythonProcess &&
    managedPythonProcess.exitCode === null &&
    managedPythonProcess.signalCode === null
  ) {
    return getPythonEntryStatus(managedPythonProcess)
  }

  const pythonDirectory = getPythonResourcesDir()
  const pythonStatus = await checkPythonEnvironment(getManagedPythonRoot())
  if (!pythonStatus.ok || !pythonStatus.executable) {
    throw new Error(pythonStatus.message ?? 'The standalone Python environment is not ready.')
  }

  const dependencyStatus = await ensurePythonDependencies(
    getManagedPythonRoot(),
    join(pythonDirectory, 'requirements.txt')
  )
  if (!dependencyStatus.ok) {
    throw new Error(dependencyStatus.message ?? 'Python dependencies are not ready.')
  }

  const child = spawn(pythonStatus.executable, [join(pythonDirectory, 'main.py'), ...args], {
    cwd: pythonDirectory,
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
      HF_HUB_DISABLE_TELEMETRY: '1'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  managedPythonProcess = child
  pythonStdoutBuffer = ''

  child.stdout?.on('data', (chunk: Buffer) => {
    handleManagedPythonStdout(chunk)
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    mainWindow?.webContents.send('python:entry-output', {
      stream: 'stderr',
      text: chunk.toString()
    })
  })
  child.on('error', (error) => {
    rejectPendingPythonRequests(`Python entry failed: ${error.message}`)
    mainWindow?.webContents.send('python:entry-status', {
      running: false,
      message: `Python entry failed to start: ${error.message}`
    })
  })
  child.on('exit', (exitCode, signal) => {
    if (managedPythonProcess === child) {
      managedPythonProcess = undefined
    }
    pythonStdoutBuffer = ''
    rejectPendingPythonRequests(
      `The Python entry stopped with exit code ${exitCode ?? 'unknown'}${signal ? ` (${signal})` : ''}.`
    )
    mainWindow?.webContents.send('python:entry-status', {
      running: false,
      exitCode,
      signal,
      message:
        exitCode === 0
          ? 'Python entry completed successfully.'
          : `Python entry stopped with exit code ${exitCode ?? 'unknown'}${signal ? ` (${signal})` : ''}.`
    })
  })

  const status = getPythonEntryStatus(child)
  mainWindow?.webContents.send('python:entry-status', status)
  return status
}

function stopManagedPythonEntry(): PythonEntryStatus {
  if (!managedPythonProcess) {
    const status = getPythonEntryStatus()
    mainWindow?.webContents.send('python:entry-status', status)
    return status
  }
  managedPythonProcess.kill('SIGTERM')
  const status = getPythonEntryStatus(managedPythonProcess)
  mainWindow?.webContents.send('python:entry-status', status)
  return status
}

function createWindow(): void {
  // Create the browser window.
  const window = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 900,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })
  mainWindow = window

  window.on('ready-to-show', () => {
    window.show()
  })

  window.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.showtimemaker.ocr1')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // IPC test
  ipcMain.on('ping', () => console.log('pong'))

  ipcMain.handle('dialog:select-input-files', async () => {
    if (!mainWindow) {
      throw new Error('The application window is unavailable.')
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select images or PDFs',
      buttonLabel: 'Choose',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Images and PDFs',
          extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'gif', 'pdf']
        }
      ]
    })
    return {
      canceled: result.canceled,
      paths: result.canceled ? [] : result.filePaths
    }
  })

  ipcMain.handle('dialog:save-text', async (_, request: unknown) => {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      throw new Error('Save text request must be an object.')
    }
    const payload = request as { text?: unknown; defaultName?: unknown }
    if (typeof payload.text !== 'string') {
      throw new Error('OCR text must be a string.')
    }
    if (!mainWindow) {
      throw new Error('The application window is unavailable.')
    }
    const defaultName =
      typeof payload.defaultName === 'string' && payload.defaultName.trim()
        ? payload.defaultName.trim()
        : 'ocr-result.txt'
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save OCR result',
      defaultPath: defaultName,
      buttonLabel: 'Save',
      filters: [
        { name: 'Text', extensions: ['txt'] },
        { name: 'Markdown', extensions: ['md'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    })
    if (result.canceled || !result.filePath) {
      return { canceled: true }
    }
    await writeFile(result.filePath, payload.text, 'utf8')
    return { canceled: false, filePath: result.filePath }
  })

  ipcMain.handle('python:get-status', () => checkPythonEnvironment(getManagedPythonRoot()))
  ipcMain.handle('python:ensure', () => ensureManagedPython(false))
  ipcMain.handle('python:repair', () => ensureManagedPython(true))
  ipcMain.handle('python:remove', () => removePythonEnvironment(getManagedPythonRoot()))
  ipcMain.handle('python:remove-dependencies', () =>
    removePythonDependencies(getManagedPythonRoot())
  )
  ipcMain.handle('python:get-dependencies-status', () => {
    const pythonDirectory = getPythonResourcesDir()
    return checkPythonDependencies(
      getManagedPythonRoot(),
      join(pythonDirectory, 'requirements.txt')
    )
  })
  ipcMain.handle('python:ensure-dependencies', () => {
    const pythonDirectory = getPythonResourcesDir()
    return ensurePythonDependencies(
      getManagedPythonRoot(),
      join(pythonDirectory, 'requirements.txt')
    )
  })
  ipcMain.handle('python:repair-dependencies', () => {
    const pythonDirectory = getPythonResourcesDir()
    return ensurePythonDependencies(
      getManagedPythonRoot(),
      join(pythonDirectory, 'requirements.txt'),
      { force: true }
    )
  })
  ipcMain.handle('python:start-entry', async (_, args: unknown) => {
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new Error('Python entry arguments must be an array of strings.')
    }
    return startManagedPythonEntry(args)
  })
  ipcMain.handle('python:stop-entry', () => stopManagedPythonEntry())
  ipcMain.handle('python:get-entry-status', () => getPythonEntryStatus())
  ipcMain.handle('python:run', async (_, args: unknown) => {
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new Error('Python arguments must be an array of strings.')
    }
    return runPythonEnvironment(getManagedPythonRoot(), args)
  })
  ipcMain.handle('python:invoke', (_, request: unknown) => {
    if (
      typeof request !== 'object' ||
      request === null ||
      Array.isArray(request) ||
      typeof (request as { action?: unknown }).action !== 'string'
    ) {
      throw new Error('Python invoke request must be an object with an action.')
    }
    return invokeManagedPythonEntry(request as Record<string, unknown>)
  })
  ipcMain.handle('python:load-model', (_, modelPath: unknown) => {
    const path =
      typeof modelPath === 'string'
        ? modelPath
        : typeof modelPath === 'object' &&
            modelPath !== null &&
            typeof (modelPath as { modelPath?: unknown }).modelPath === 'string'
          ? (modelPath as { modelPath: string }).modelPath
          : undefined
    if (!path?.trim()) {
      throw new Error('A local model path is required.')
    }
    return invokeManagedPythonEntry({
      action: 'load',
      model_path: path.trim()
    })
  })
  ipcMain.handle('python:run-ocr', (_, request: unknown) => {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      throw new Error('OCR request must be an object.')
    }
    const payload = request as {
      modelPath?: unknown
      model_path?: unknown
      imagePath?: unknown
      image_path?: unknown
      prompt?: unknown
      maxTokens?: unknown
      max_tokens?: unknown
      temperature?: unknown
    }
    const modelPath =
      typeof payload.modelPath === 'string'
        ? payload.modelPath
        : typeof payload.model_path === 'string'
          ? payload.model_path
          : undefined
    const rawImagePath = payload.imagePath ?? payload.image_path
    const imagePaths =
      typeof rawImagePath === 'string'
        ? [rawImagePath]
        : Array.isArray(rawImagePath) &&
            rawImagePath.every((item): item is string => typeof item === 'string')
          ? rawImagePath
          : undefined
    if (!modelPath?.trim()) {
      throw new Error('A local model path is required.')
    }
    if (!imagePaths || imagePaths.length === 0) {
      throw new Error('At least one local image or PDF path is required.')
    }
    if (imagePaths.some((item) => !item.trim())) {
      throw new Error('Every OCR input path must be non-empty.')
    }

    const invokePayload: Record<string, unknown> = {
      action: 'ocr',
      model_path: modelPath.trim(),
      images: imagePaths.map((item) => item.trim())
    }
    if (typeof payload.prompt === 'string') {
      invokePayload.prompt = payload.prompt
    }
    if (typeof payload.maxTokens === 'number') {
      invokePayload.max_tokens = payload.maxTokens
    } else if (typeof payload.max_tokens === 'number') {
      invokePayload.max_tokens = payload.max_tokens
    }
    if (typeof payload.temperature === 'number') {
      invokePayload.temperature = payload.temperature
    }
    return invokeManagedPythonEntry(invokePayload)
  })

  ipcMain.handle('model:list', () => getSupportedModels())
  ipcMain.handle('model:get-status', (_, modelId: unknown) =>
    checkModel(getModelsRoot(), validateModelId(modelId))
  )
  ipcMain.handle('model:ensure', (_, modelId: unknown) => {
    const id = validateModelId(modelId)
    return ensureModel(getModelsRoot(), id, {
      onProgress: (progress) => {
        mainWindow?.webContents.send('model:progress', { modelId: id, ...progress })
      }
    })
  })
  ipcMain.handle('model:remove', (_, modelId: unknown) =>
    removeModel(getModelsRoot(), validateModelId(modelId))
  )

  createWindow()

  void ensureManagedPython(false)
    .then(async (status) => {
      if (!status.ok) return
      try {
        await startManagedPythonEntry()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        mainWindow?.webContents.send('python:entry-status', {
          running: false,
          message: `Failed to start Python entry: ${message}`
        })
      }
    })
    .catch(async (error) => {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`Failed to prepare the standalone Python environment: ${message}`)
      const status = await checkPythonEnvironment(getManagedPythonRoot())
      mainWindow?.webContents.send('python:status', {
        ...status,
        ok: false,
        healthy: false,
        valid: false,
        state: 'invalid',
        message: `Failed to prepare the standalone Python environment: ${message}`
      })
    })

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
