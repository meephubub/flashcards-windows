import {
  AlertTriangle,
  ListPlus,
  Play,
  Plus,
  Shield,
  Square,
  Unlock,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";

export type BlockedApp = {
  id: string;
  label: string;
  executable_name: string;
  short_name: string;
  executable_path?: string | null;
};

export type RunningApp = {
  process_id: number;
  label: string;
  executable_name: string;
  short_name: string;
  executable_path: string;
};

export type FocusStatus = {
  active: boolean;
  blocking: boolean;
  blocked_apps: BlockedApp[];
  cooldown_remaining_secs?: number | null;
  cooldown_ends_at?: number | null;
};

type FocusModePanelProps = {
  onClose: () => void;
};

const COOLDOWN_SECONDS = 5 * 60;

export function FocusModePanel({ onClose }: FocusModePanelProps) {
  const [status, setStatus] = useState<FocusStatus | null>(null);
  const [newApp, setNewApp] = useState("");
  const [runningApps, setRunningApps] = useState<RunningApp[]>([]);
  const [loadingRunningApps, setLoadingRunningApps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const next = await invoke<FocusStatus>("focus_get_status");
      setStatus(next);
      setError(null);
    } catch {
      // Non-Tauri environments can still render the panel.
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;

    void loadStatus();

    (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        unlisten = await listen<FocusStatus>(
          "focus-mode-updated",
          (event) => {
            if (mounted) setStatus(event.payload);
          },
        );
      } catch {
        // Non-Tauri environment.
      }
    })();

    const interval = window.setInterval(() => {
      void loadStatus();
    }, 1000);

    return () => {
      mounted = false;
      unlisten?.();
      window.clearInterval(interval);
    };
  }, [loadStatus]);

  const blockedApps = status?.blocked_apps ?? [];
  const cooldownRemaining = status?.cooldown_remaining_secs ?? 0;
  const inCooldown = Boolean(status?.blocking && cooldownRemaining > 0);
  const mode = status?.blocking
    ? inCooldown
      ? "cooldown"
      : "active"
    : "off";

  const runStatusCommand = useCallback(
    async <T,>(command: string, args: Record<string, unknown>) => {
      setBusy(true);
      setError(null);
      try {
        const next = await invoke<T>(command, args);
        setStatus(next as unknown as FocusStatus);
        return next;
      } catch (caught) {
        const message =
          caught instanceof Error ? caught.message : String(caught);
        setError(message);
        throw caught;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const addApp = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const raw = newApp.trim();
      if (!raw) return;

      const app: BlockedApp = normalizeTextApp(raw);
      await runStatusCommand<FocusStatus>("focus_add_app", { app });
      setNewApp("");
    },
    [newApp, runStatusCommand],
  );

  const removeApp = useCallback(
    async (app: BlockedApp) => {
      await runStatusCommand<FocusStatus>("focus_remove_app", { id: app.id });
    },
    [runStatusCommand],
  );

  const startFocus = useCallback(async () => {
    await runStatusCommand<FocusStatus>("focus_start", {});
  }, [runStatusCommand]);

  const endFocus = useCallback(async () => {
    await runStatusCommand<FocusStatus>("focus_stop_request", {});
  }, [runStatusCommand]);

  const unblockApps = useCallback(async () => {
    await runStatusCommand<FocusStatus>("focus_unblock_apps", {});
  }, [runStatusCommand]);

  const scanRunningApps = useCallback(async () => {
    setLoadingRunningApps(true);
    setError(null);
    try {
      const apps = await invoke<RunningApp[]>("focus_list_running_apps");
      setRunningApps(apps);
    } catch (caught) {
      const message =
        caught instanceof Error ? caught.message : String(caught);
      setError(message);
    } finally {
      setLoadingRunningApps(false);
    }
  }, []);

  const addAllOpenApps = useCallback(async () => {
    if (runningApps.length === 0) {
      await scanRunningApps();
    }

    const apps =
      runningApps.length > 0
        ? runningApps
        : await invoke<RunningApp[]>("focus_list_running_apps");

    const normalized = apps.map(normalizeRunningApp);
    await runStatusCommand<FocusStatus>("focus_set_apps", {
      apps: [...blockedApps, ...normalized],
    });
    setRunningApps([]);
  }, [blockedApps, runStatusCommand, runningApps, scanRunningApps]);

  const clearOpenApps = useCallback(() => {
    setRunningApps([]);
  }, []);

  return (
    <section className="panel focus-panel">
      <header className="focus-header">
        <div>
          <p className="eyebrow">Focus Mode</p>
          <h1>Block distractions</h1>
        </div>
        <span className={`focus-status focus-status--${mode}`}>
          {mode === "active" ? "Active" : mode === "cooldown" ? "Cooldown" : "Off"}
        </span>
      </header>

      <div className="focus-hero">
        <div className="focus-orb">
          <Shield size={30} />
        </div>
        <div className="focus-hero-copy">
          <p className="focus-kicker">
            {mode === "active"
              ? "Apps are being force quit while focus is on."
              : mode === "cooldown"
                ? "Apps stay blocked until the cooldown ends."
                : "Force quit selected apps when focus starts."}
          </p>
          <strong className="focus-countdown">
            {mode === "cooldown" ? formatSeconds(cooldownRemaining) : mode === "active" ? "ON" : "OFF"}
          </strong>
          <span>
            {mode === "cooldown"
              ? `${formatSeconds(COOLDOWN_SECONDS - cooldownRemaining)} elapsed`
              : "Configured apps are saved locally on this device."}
          </span>
        </div>
      </div>

      {error && (
        <div className="focus-error">
          <AlertTriangle size={15} />
          <span>{error}</span>
        </div>
      )}

      <div className="focus-actions">
        {mode === "off" ? (
          <button className="focus-primary" onClick={() => void startFocus()} disabled={busy}>
            <Play size={16} />
            Start Focus
          </button>
        ) : mode === "active" ? (
          <button className="focus-secondary" onClick={() => void endFocus()} disabled={busy}>
            <Square size={16} />
            End Focus
          </button>
        ) : (
          <button className="focus-secondary focus-secondary--disabled" disabled>
            <Unlock size={16} />
            Unblock in {formatSeconds(cooldownRemaining)}
          </button>
        )}

        {mode === "cooldown" && cooldownRemaining <= 0 ? (
          <button className="focus-ghost" onClick={() => void unblockApps()} disabled={busy}>
            <Unlock size={16} />
            Unblock Apps
          </button>
        ) : null}
      </div>

      <section className="focus-card">
        <div className="focus-card-header">
          <div>
            <h2>Blocked apps</h2>
            <p>{blockedApps.length} saved</p>
          </div>
        </div>

        {blockedApps.length === 0 ? (
          <div className="focus-empty">
            Add an app name, executable, or path to begin.
          </div>
        ) : (
          <div className="focus-app-list">
            {blockedApps.map((app) => (
              <div className="focus-app-chip" key={app.id}>
                <div>
                  <strong>{app.label}</strong>
                  <span>{app.executable_path ?? app.executable_name}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void removeApp(app)}
                  disabled={busy}
                  aria-label={`Remove ${app.label}`}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}

        <form className="focus-add-row" onSubmit={(event) => void addApp(event)}>
          <input
            value={newApp}
            onChange={(event) => setNewApp(event.target.value)}
            placeholder="chrome.exe or C:\\Apps\\chrome.exe"
            disabled={busy}
          />
          <button type="submit" disabled={!newApp.trim() || busy}>
            <Plus size={15} />
            Add
          </button>
        </form>
      </section>

      <section className="focus-card">
        <div className="focus-card-header">
          <div>
            <h2>Open apps</h2>
            <p>Add everything currently running, except this app.</p>
          </div>
          <button
            type="button"
            className="focus-ghost focus-ghost--compact"
            onClick={() => void scanRunningApps()}
            disabled={loadingRunningApps || busy}
          >
            <ListPlus size={15} />
            {runningApps.length > 0 ? "Refresh" : "Scan"}
          </button>
        </div>

        {runningApps.length > 0 ? (
          <>
            <div className="focus-open-list">
              {runningApps.map((app) => (
                <div className="focus-open-row" key={`${app.process_id}-${app.executable_path}`}>
                  <div>
                    <strong>{app.label}</strong>
                    <span>{app.executable_name}</span>
                  </div>
                  <small>PID {app.process_id}</small>
                </div>
              ))}
            </div>
            <div className="focus-open-actions">
              <button
                type="button"
                className="focus-secondary"
                onClick={() => void addAllOpenApps()}
                disabled={busy || runningApps.length === 0}
              >
                <ListPlus size={15} />
                Add all open apps
              </button>
              <button
                type="button"
                className="focus-ghost"
                onClick={clearOpenApps}
              >
                Clear
              </button>
            </div>
          </>
        ) : (
          <div className="focus-empty focus-empty--compact">
            {loadingRunningApps ? "Scanning open apps..." : "Scan open apps to bulk-add your current distractions."}
          </div>
        )}
      </section>

      <footer className="footer-row focus-footer">
        <button className="ghost-button" onClick={onClose}>
          Back
        </button>
        <span>Shortcut: Ctrl + Shift + F</span>
      </footer>
    </section>
  );
}

function normalizeTextApp(raw: string): BlockedApp {
  const trimmed = raw.trim();
  const fileName = trimmed.split(/[\\/]/).pop() ?? trimmed;
  const shortName = fileName.replace(/\.[^.]+$/, "");
  return {
    id: makeId(),
    label: shortName || fileName,
    executable_name: fileName,
    short_name: shortName,
    executable_path: trimmed.includes("\\") || trimmed.includes("/") ? trimmed : undefined,
  };
}

function normalizeRunningApp(app: RunningApp): BlockedApp {
  const fileName = app.executable_path.split(/[\\/]/).pop() ?? app.executable_name;
  const shortName = fileName.replace(/\.[^.]+$/, "");
  return {
    id: makeId(),
    label: app.label || shortName || fileName,
    executable_name: fileName,
    short_name: shortName,
    executable_path: app.executable_path,
  };
}

function formatSeconds(totalSeconds: number) {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = safeSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function makeId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
