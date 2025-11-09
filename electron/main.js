const { app, BrowserWindow, shell, Menu } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const isDev = !app.isPackaged;

let mainWindow = null;
const PROD_PORT = process.env.PORT || 5123;
let nextServer = null;
let loggingInitialized = false;
let serverSpawned = false;
let diagnosticLogged = false;

// Ensure single instance
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function setupLogging() {
  try {
    if (loggingInitialized) return undefined;
    loggingInitialized = true;
    const logsDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, 'app.log');
    const stream = fs.createWriteStream(logFile, { flags: 'a' });

    const formatArg = (a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'object') {
        try { return JSON.stringify(a); } catch { return String(a); }
      }
      return String(a);
    };

    const write = (level, args) => {
      const line = `[${new Date().toISOString()}] [${level}] ${args.map(formatArg).join(' ')}\n`;
      try { stream.write(line); } catch {}
    };

    // File-only logging to avoid EPIPE on closed stdio in packaged apps
    console.log = (...args) => { write('INFO', args); };
    console.info = (...args) => { write('INFO', args); };
    console.warn = (...args) => { write('WARN', args); };
    console.error = (...args) => { write('ERROR', args); };

    process.on('uncaughtException', (e) => console.error('Uncaught exception', e));
    process.on('unhandledRejection', (r) => console.error('Unhandled rejection', r));

    return logFile;
  } catch (e) {
    return undefined;
  }
}

function waitForServer(url, timeoutMs = 60000, intervalMs = 300) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryRequest = () => {
      const req = http.get(url, (res) => {
        res.destroy();
        resolve(true);
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error('Server did not start within timeout'));
        } else {
          setTimeout(tryRequest, intervalMs);
        }
      });
    };
    tryRequest();
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
    show: false,
    autoHideMenuBar: true,
  });

  mainWindow.setMenuBarVisibility(false);

  mainWindow.on('ready-to-show', () => mainWindow.show());

  // Capture renderer console and load failures into logs
  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const lvl = level === 2 ? 'WARN' : level === 3 ? 'ERROR' : 'INFO';
    console.log(`[Renderer ${lvl}]`, message, sourceId, line);
  });
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    console.error('did-fail-load', { errorCode, errorDescription, validatedURL, isMainFrame });
  });
  mainWindow.webContents.on('did-finish-load', () => {
    console.log('Window finished load', { url: mainWindow.webContents.getURL() });
  });

  // Open external links in the default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  if (isDev) {
    mainWindow.loadURL('http://localhost:9002');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadURL('data:text/html,<html lang="en"><body style="font-family:Arial, sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;color:#444;">Starting server...</body></html>');
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function diagnoseEnvironment(dir) {
  if (diagnosticLogged) return; diagnosticLogged = true;
  const results = {};
  try { results.nodeEnv = process.env.NODE_ENV; } catch { results.nodeEnv = 'unknown'; }
  try { results.cwd = process.cwd(); } catch { results.cwd = 'unknown'; }
  results.dir = dir;
  results.packageJsonExists = fs.existsSync(path.join(dir, 'package.json'));
  results.nextDirExists = fs.existsSync(path.join(dir, '.next'));
  results.nodeModulesExists = fs.existsSync(path.join(dir, 'node_modules'));
  try { results.nextVersion = require(path.join(dir, 'node_modules', 'next', 'package.json')).version; } catch { results.nextVersion = 'missing'; }
  try { results.reactVersion = require(path.join(dir, 'node_modules', 'react', 'package.json')).version; } catch { results.reactVersion = 'missing'; }
  try { results.reactDomVersion = require(path.join(dir, 'node_modules', 'react-dom', 'package.json')).version; } catch { results.reactDomVersion = 'missing'; }
  console.log('[diagnostics]', results);
}

async function startProdServer() {
  if (serverSpawned) {
    console.log('Next server already spawned, skipping');
    return;
  }
  serverSpawned = true;
  try {
    // Force production for packaged run
    process.env.NODE_ENV = 'production';

    const next = require('next');
    const http = require('http');

    const dir = app.getAppPath(); // resources/app
    diagnoseEnvironment(dir);
    const dev = false;
    const hostname = 'localhost';
    const port = Number(PROD_PORT);

    console.log('Starting Next internal server', { dir, port, forcedNodeEnv: process.env.NODE_ENV });

    const nextApp = next({ dev, dir });
    const handle = nextApp.getRequestHandler();
    await nextApp.prepare();

    nextServer = http.createServer((req, res) => {
      handle(req, res);
    });

    await new Promise((resolve, reject) => {
      nextServer.once('error', reject);
      nextServer.listen(port, hostname, () => resolve(null));
    });

    console.log('Next internal server listening', { port });
    return;
  } catch (e) {
    console.error('Failed to start internal Next server', e);
  }

  // Fallback: spawn next start if internal API failed
  try {
    const nextBin = path.join(app.getAppPath(), 'node_modules', 'next', 'dist', 'bin', 'next');
    console.log('Attempting fallback spawn', { nextBin });
    const spawn = require('child_process').spawn;
    const child = spawn(process.execPath, [nextBin, 'start', '-p', String(PROD_PORT)], {
      cwd: app.getAppPath(),
      env: { ...process.env, NODE_ENV: 'production', PORT: String(PROD_PORT), NEXT_TELEMETRY_DISABLED: '1' },
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', d => console.log('[fallback stdout]', d.toString().trim()));
    child.stderr.on('data', d => console.error('[fallback stderr]', d.toString().trim()));
    child.on('exit', code => console.error('fallback next exited', code));
  } catch (spawnErr) {
    console.error('Fallback spawn failed', spawnErr);
    serverSpawned = false;
  }
}

app.on('ready', async () => {
  // Remove the default application menu across platforms
  Menu.setApplicationMenu(null);

  const logFile = setupLogging();
  console.log('App ready', {
    isDev,
    appPath: app.getAppPath(),
    userData: app.getPath('userData'),
    prodPort: PROD_PORT,
    envPORT: process.env.PORT,
  });
  if (logFile) console.log('Logging to', logFile);

  if (!isDev) {
    startProdServer();
    createWindow();
    try {
      await waitForServer(`http://localhost:${PROD_PORT}`);
      if (mainWindow) mainWindow.loadURL(`http://localhost:${PROD_PORT}`);
    } catch (e) {
      console.error('Server readiness timeout', e);
      if (mainWindow) {
        mainWindow.loadURL('data:text/html,<html lang="en"><body style="font-family:Arial, sans-serif;padding:2rem;">\n<h2>Failed to start internal server</h2>\n<p>' + (e.message || 'Unknown error') + '</p>\n<p>See logs in your AppData folder.</p>\n</body></html>');
      }
    }
  } else {
    createWindow();
  }
});

app.on('before-quit', () => {
  if (nextServer) {
    try { nextServer.close(); } catch {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  }
});
