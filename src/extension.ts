import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

type RegistryEntry = {
  machineId: string;
  sessionId: string;
  updatedAt: number;
};

type RegistryData = {
  version: 1;
  windows: Record<string, RegistryEntry>;
};

const REGISTRY_FILE_NAME = 'window-registry.json';
let heartbeatTimer: NodeJS.Timeout | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const windowId = buildWindowId();
  const registryPath = getRegistryPath(context);
  const outputChannel = vscode.window.createOutputChannel('Smart Quit', { log: true });

  context.subscriptions.push(outputChannel);

  context.subscriptions.push(
    vscode.commands.registerCommand('smartQuit.handleCmdQ', async () => {
      await withRegistryLock(registryPath, async () => {
        const registry = await readRegistry(registryPath);
        pruneStaleWindows(registry, getStaleWindowThresholdMs());
        registry.windows[windowId] = createRegistryEntry();
        await writeRegistry(registryPath, registry);

        const activeWindowCount = Object.keys(registry.windows).length;
        if (activeWindowCount > 1) {
          // Remove self from registry before closing so other windows see the
          // accurate count immediately, avoiding the async-dispose race condition.
          delete registry.windows[windowId];
          const remainingCount = Object.keys(registry.windows).length;
          await writeRegistry(registryPath, registry);

          if (remainingCount === 0) {
            // All other entries were stale ghosts — we're actually the last window.
            await vscode.commands.executeCommand('workbench.action.quit');
            return;
          }

          if (showNotifications()) {
            void vscode.window.showInformationMessage('Smart Quit closed the current window.');
          }
          await vscode.commands.executeCommand('workbench.action.closeWindow');
          return;
        }

        await vscode.commands.executeCommand('workbench.action.quit');
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('smartQuit.showStatus', async () => {
      const status = await withRegistryLock(registryPath, async () => {
        const registry = await readRegistry(registryPath);
        pruneStaleWindows(registry, getStaleWindowThresholdMs());
        registry.windows[windowId] = createRegistryEntry();
        await writeRegistry(registryPath, registry);
        return buildStatusSnapshot(windowId, registryPath, registry);
      });

      outputChannel.clear();
      outputChannel.info(status);
      outputChannel.show(true);
    })
  );

  await withRegistryLock(registryPath, async () => {
    const registry = await readRegistry(registryPath);
    pruneStaleWindows(registry, getStaleWindowThresholdMs());
    registry.windows[windowId] = createRegistryEntry();
    await writeRegistry(registryPath, registry);
  });

  const refreshHeartbeat = async (): Promise<void> => {
    try {
      await withRegistryLock(registryPath, async () => {
        const registry = await readRegistry(registryPath);
        pruneStaleWindows(registry, getStaleWindowThresholdMs());
        registry.windows[windowId] = createRegistryEntry();
        await writeRegistry(registryPath, registry);
      });
    } catch (error) {
      console.error('Smart Quit heartbeat failed', error);
    }
  };

  heartbeatTimer = setInterval(() => {
    void refreshHeartbeat();
  }, getHeartbeatIntervalMs());

  context.subscriptions.push(
    new vscode.Disposable(() => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    })
  );

  context.subscriptions.push(
    new vscode.Disposable(() => {
      void withRegistryLock(registryPath, async () => {
        const registry = await readRegistry(registryPath);
        delete registry.windows[windowId];
        await writeRegistry(registryPath, registry);
      });
    })
  );
}

export function deactivate(): Thenable<void> | void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }
}

function buildWindowId(): string {
  const seed = `${vscode.env.machineId}:${vscode.env.sessionId}:${process.pid}:${Date.now()}:${crypto.randomUUID()}`;
  return crypto.createHash('sha256').update(seed).digest('hex');
}

function getRegistryPath(context: vscode.ExtensionContext): string {
  return path.join(context.globalStorageUri.fsPath, REGISTRY_FILE_NAME);
}

function getLockPath(registryPath: string): string {
  return `${registryPath}.lock`;
}

function createRegistryEntry(): RegistryEntry {
  return {
    machineId: vscode.env.machineId,
    sessionId: vscode.env.sessionId,
    updatedAt: Date.now()
  };
}

function getHeartbeatIntervalMs(): number {
  return vscode.workspace.getConfiguration('smartQuit').get<number>('heartbeatIntervalMs', 4000);
}

function getStaleWindowThresholdMs(): number {
  return vscode.workspace.getConfiguration('smartQuit').get<number>('staleWindowThresholdMs', 12000);
}

function showNotifications(): boolean {
  return vscode.workspace.getConfiguration('smartQuit').get<boolean>('showNotifications', false);
}

function buildStatusSnapshot(currentWindowId: string, registryPath: string, registry: RegistryData): string {
  const now = Date.now();
  const windows = Object.entries(registry.windows)
    .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
    .map(([windowId, entry], index) => {
      const ageMs = now - entry.updatedAt;
      const marker = windowId === currentWindowId ? 'current' : 'other';
      return [
        `${index + 1}. ${marker} window`,
        `   windowId: ${windowId}`,
        `   machineId: ${entry.machineId}`,
        `   sessionId: ${entry.sessionId}`,
        `   updatedAt: ${new Date(entry.updatedAt).toISOString()} (${ageMs}ms ago)`
      ].join('\n');
    });

  return [
    `Smart Quit status generated at ${new Date(now).toISOString()}`,
    `Tracked VS Code windows: ${windows.length}`,
    `Current window id: ${currentWindowId}`,
    `Registry path: ${registryPath}`,
    `Heartbeat interval: ${getHeartbeatIntervalMs()}ms`,
    `Stale threshold: ${getStaleWindowThresholdMs()}ms`,
    '',
    ...windows
  ].join('\n');
}

function pruneStaleWindows(registry: RegistryData, staleThresholdMs: number): void {
  const cutoff = Date.now() - staleThresholdMs;
  for (const [windowId, entry] of Object.entries(registry.windows)) {
    if (entry.updatedAt < cutoff) {
      delete registry.windows[windowId];
    }
  }
}

async function ensureRegistryDirectory(registryPath: string): Promise<void> {
  await fs.mkdir(path.dirname(registryPath), { recursive: true });
}

async function readRegistry(registryPath: string): Promise<RegistryData> {
  await ensureRegistryDirectory(registryPath);

  try {
    const content = await fs.readFile(registryPath, 'utf8');
    const parsed = JSON.parse(content) as Partial<RegistryData>;
    return {
      version: 1,
      windows: parsed.windows ?? {}
    };
  } catch (error) {
    if (isMissingFileError(error)) {
      return {
        version: 1,
        windows: {}
      };
    }

    console.error('Smart Quit registry read failed, resetting registry', error);
    return {
      version: 1,
      windows: {}
    };
  }
}

async function writeRegistry(registryPath: string, registry: RegistryData): Promise<void> {
  await ensureRegistryDirectory(registryPath);
  await fs.writeFile(registryPath, JSON.stringify(registry, null, 2), 'utf8');
}

async function withRegistryLock<T>(registryPath: string, callback: () => Promise<T>): Promise<T> {
  const lockPath = getLockPath(registryPath);
  const start = Date.now();

  await ensureRegistryDirectory(registryPath);

  while (true) {
    try {
      const handle = await fs.open(lockPath, 'wx');
      try {
        return await callback();
      } finally {
        await handle.close();
        await fs.unlink(lockPath).catch(() => undefined);
      }
    } catch (error) {
      if (!isAlreadyExistsError(error)) {
        throw error;
      }

      if (Date.now() - start > 2000) {
        await fs.unlink(lockPath).catch(() => undefined);
      }

      await delay(50);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMissingFileError(error: unknown): error is NodeJS.ErrnoException {
  return isNodeError(error, 'ENOENT');
}

function isAlreadyExistsError(error: unknown): error is NodeJS.ErrnoException {
  return isNodeError(error, 'EEXIST');
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code;
}