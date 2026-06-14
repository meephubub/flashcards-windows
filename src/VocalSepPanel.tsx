import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  Circle,
  Pause,
  Play,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

interface VocalSepPanelProps {
  onClose: () => void;
}

interface AudioDevice {
  id: string;
  name: string;
  isInput: boolean;
  isOutput: boolean;
  isLoopback: boolean;
  isDefault: boolean;
}

interface VocalSepStats {
  running: boolean;
  latencyMs: number;
  chunksProcessed: number;
  inputSampleRate: number;
  outputSampleRate: number;
  gpuAccelerated: boolean;
  accelerator: string;
  processingMode: string;
  instrumentalMix: number;
  interferenceEvents: number;
  error: string | null;
}

const DEFAULT_STATS: VocalSepStats = {
  running: false,
  latencyMs: 0,
  chunksProcessed: 0,
  inputSampleRate: 0,
  outputSampleRate: 0,
  gpuAccelerated: false,
  accelerator: "CPU",
  processingMode: "stereo-center",
  instrumentalMix: 1,
  interferenceEvents: 0,
  error: null,
};

const MODEL_PATH = import.meta.env.VITE_VOCAL_SEP_MODEL_PATH?.trim() || "";
const CONFIG_PATH = import.meta.env.VITE_VOCAL_SEP_CONFIG_PATH?.trim() || "";

function fileName(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

function formatProcessingMode(mode: string): string {
  switch (mode) {
    case "mdx-net":
      return "MDX-Net";
    case "bs-roformer":
      return "BS-RoFormer";
    case "stereo-center":
      return "Stereo center";
    default:
      return mode;
  }
}

export function VocalSepPanel({ onClose }: VocalSepPanelProps) {
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [inputDeviceId, setInputDeviceId] = useState<string>("");
  const [outputDeviceId, setOutputDeviceId] = useState<string>("");
  const [instrumentalMix, setInstrumentalMix] = useState(1);
  const [stats, setStats] = useState<VocalSepStats>(DEFAULT_STATS);
  const [loadingDevices, setLoadingDevices] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loopbackDevices = useMemo(
    () => devices.filter((d) => d.isLoopback),
    [devices],
  );
  const outputDevices = useMemo(
    () => devices.filter((d) => d.isOutput),
    [devices],
  );

  const setupReady = Boolean(MODEL_PATH);

  const refreshDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const list = await invoke<AudioDevice[]>("vocal_sep_list_devices");
      setDevices(list);
      if (!inputDeviceId) {
        const defaultLoopback =
          list.find((d) => d.isLoopback && d.isDefault) ??
          list.find((d) => d.isLoopback);
        if (defaultLoopback) setInputDeviceId(defaultLoopback.id);
      }
      if (!outputDeviceId) {
        const defaultOutput =
          list.find((d) => d.isOutput && d.isDefault) ??
          list.find((d) => d.isOutput);
        if (defaultOutput) setOutputDeviceId(defaultOutput.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDevices(false);
    }
  }, [inputDeviceId, outputDeviceId]);

  const refreshStatus = useCallback(async () => {
    try {
      const status = await invoke<VocalSepStats>("vocal_sep_get_status");
      setStats(status);
      if (status.error) setError(status.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
    void refreshStatus();
  }, [refreshDevices, refreshStatus]);

  useEffect(() => {
    let disposed = false;
    let unlistenFn: (() => void) | undefined;
    let pollId: ReturnType<typeof setInterval> | undefined;

    listen<VocalSepStats>("vocal-sep-stats", (event) => {
      setStats(event.payload);
      if (event.payload.error) setError(event.payload.error);
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenFn = unlisten;
        }
      })
      .catch(() => {
        pollId = setInterval(() => {
          void refreshStatus();
        }, 500);
      });

    return () => {
      disposed = true;
      unlistenFn?.();
      if (pollId) clearInterval(pollId);
    };
  }, [refreshStatus]);

  const handleMixChange = async (value: number) => {
    setInstrumentalMix(value);
    if (stats.running) {
      try {
        await invoke("vocal_sep_set_mix", { mix: value });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleStart = async () => {
    setStarting(true);
    setError(null);
    try {
      await invoke("vocal_sep_start", {
        inputDeviceId: inputDeviceId || null,
        outputDeviceId: outputDeviceId || null,
        instrumentalMix,
        modelPath: MODEL_PATH || null,
        configPath: CONFIG_PATH || null,
      });
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    try {
      await invoke("vocal_sep_stop");
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const sameDeviceWarning =
    inputDeviceId &&
    outputDeviceId &&
    inputDeviceId.replace("loopback:", "output:") === outputDeviceId;

  return (
    <div className="vocal-sep-panel">
      <header className="vocal-sep-header">
        <button
          type="button"
          className="vocal-sep-icon-btn"
          onClick={onClose}
          aria-label="Back"
        >
          <ArrowLeft size={15} strokeWidth={1.75} />
        </button>
        <div className="vocal-sep-header-main">
          <h1 className="vocal-sep-heading">Vocal Remover</h1>
          <div className="vocal-sep-status">
            <Circle
              size={6}
              fill="currentColor"
              className={
                stats.running ? "vocal-sep-status-dot--live" : "vocal-sep-status-dot"
              }
            />
            <span>{stats.running ? "Live" : "Idle"}</span>
          </div>
        </div>
        <button
          type="button"
          className="vocal-sep-icon-btn"
          onClick={() => void refreshDevices()}
          aria-label="Refresh devices"
        >
          <RefreshCw
            size={14}
            strokeWidth={1.75}
            className={loadingDevices ? "vocal-sep-spin" : ""}
          />
        </button>
      </header>

      <div className="vocal-sep-body">
        <section className="vocal-sep-setup">
          <div className={`vocal-sep-setup-row ${MODEL_PATH ? "ok" : "missing"}`}>
            <span className="vocal-sep-setup-label">Model</span>
            <span className="vocal-sep-setup-value">
              {MODEL_PATH ? fileName(MODEL_PATH) : "Not set in .env"}
            </span>
          </div>
          <div className={`vocal-sep-setup-row ${CONFIG_PATH ? "ok" : ""}`}>
            <span className="vocal-sep-setup-label">Config</span>
            <span className="vocal-sep-setup-value">
              {CONFIG_PATH
                ? fileName(CONFIG_PATH)
                : "Optional (MDX-Net uses built-in defaults)"}
            </span>
          </div>
          {!setupReady && (
            <p className="vocal-sep-hint">
              Add <code>VITE_VOCAL_SEP_MODEL_PATH</code> to <code>.env</code>{" "}
              (optional <code>VITE_VOCAL_SEP_CONFIG_PATH</code> for MDX-Net /
              BS-RoFormer), then restart the dev server.
            </p>
          )}
        </section>

        {stats.running && stats.processingMode === "mdx-net" && (
          <p className="vocal-sep-hint">
            MDX-Net buffers ~6 seconds of audio before the first separated output.
            With VB-Cable: set Windows playback to <strong>CABLE Input</strong>, capture{" "}
            <strong>CABLE Output</strong> (loopback), and set this app&apos;s output to your
            headphones or speakers.
          </p>
        )}

        {error && <p className="vocal-sep-alert vocal-sep-alert--error">{error}</p>}

        {sameDeviceWarning && (
          <p className="vocal-sep-alert vocal-sep-alert--warn">
            Same input and output device — use headphones or a virtual cable to
            avoid feedback.
          </p>
        )}

        {stats.interferenceEvents > 0 && (
          <p className="vocal-sep-alert vocal-sep-alert--warn">
            Interference reset ×{stats.interferenceEvents}
          </p>
        )}

        <div className="vocal-sep-field">
          <label className="vocal-sep-field-label" htmlFor="vocal-sep-input">
            Capture
          </label>
          <select
            id="vocal-sep-input"
            className="vocal-sep-control"
            value={inputDeviceId}
            onChange={(e) => setInputDeviceId(e.target.value)}
            disabled={stats.running || loadingDevices}
          >
            {loopbackDevices.length === 0 && (
              <option value="">No loopback devices</option>
            )}
            {loopbackDevices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
                {device.isDefault ? " · default" : ""}
              </option>
            ))}
          </select>
        </div>

        <div className="vocal-sep-field">
          <label className="vocal-sep-field-label" htmlFor="vocal-sep-output">
            Output
          </label>
          <select
            id="vocal-sep-output"
            className="vocal-sep-control"
            value={outputDeviceId}
            onChange={(e) => setOutputDeviceId(e.target.value)}
            disabled={stats.running || loadingDevices}
          >
            {outputDevices.length === 0 && (
              <option value="">No output devices</option>
            )}
            {outputDevices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
                {device.isDefault ? " · default" : ""}
              </option>
            ))}
          </select>
        </div>

        <div className="vocal-sep-field">
          <div className="vocal-sep-field-label-row">
            <label className="vocal-sep-field-label" htmlFor="vocal-sep-mix">
              Mix
            </label>
            <span className="vocal-sep-mix-pct">
              {Math.round(instrumentalMix * 100)}% instrumental
            </span>
          </div>
          <input
            id="vocal-sep-mix"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={instrumentalMix}
            onChange={(e) => void handleMixChange(Number(e.target.value))}
            className="vocal-sep-range"
          />
        </div>

        <dl className="vocal-sep-metrics">
          <div>
            <dt>Mode</dt>
            <dd>{formatProcessingMode(stats.processingMode)}</dd>
          </div>
          <div>
            <dt>Latency</dt>
            <dd>
              {stats.latencyMs > 0 ? `${stats.latencyMs.toFixed(0)} ms` : "—"}
            </dd>
          </div>
          <div>
            <dt>Engine</dt>
            <dd>{stats.accelerator}</dd>
          </div>
        </dl>
      </div>

      <footer className="vocal-sep-footer">
        {stats.running ? (
          <button
            type="button"
            className="vocal-sep-primary vocal-sep-primary--stop"
            onClick={() => void handleStop()}
          >
            <Pause size={14} strokeWidth={2} />
            Stop
          </button>
        ) : (
          <button
            type="button"
            className="vocal-sep-primary"
            onClick={() => void handleStart()}
            disabled={
              starting || !inputDeviceId || !outputDeviceId || !setupReady
            }
          >
            {starting ? (
              <RefreshCw size={14} className="vocal-sep-spin" strokeWidth={2} />
            ) : (
              <Play size={14} strokeWidth={2} />
            )}
            Start
          </button>
        )}
      </footer>
    </div>
  );
}
