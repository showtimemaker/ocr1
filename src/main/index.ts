import { app, shell, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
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
      PYTHONUNBUFFERED: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  managedPythonProcess = child

  child.stdout?.on('data', (chunk: Buffer) => {
    mainWindow?.webContents.send('python:entry-output', {
      stream: 'stdout',
      text: chunk.toString()
    })
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    mainWindow?.webContents.send('python:entry-output', {
      stream: 'stderr',
      text: chunk.toString()
    })
  })
  child.on('error', (error) => {
    mainWindow?.webContents.send('python:entry-status', {
      running: false,
      message: `Python entry failed to start: ${error.message}`
    })
  })
  child.on('exit', (exitCode, signal) => {
    if (managedPythonProcess === child) {
      managedPythonProcess = undefined
    }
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
    width: 900,
    height: 670,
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
