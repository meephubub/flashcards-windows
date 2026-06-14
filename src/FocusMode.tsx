import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  ArrowLeft,
  BanIcon,
  CheckCircle2,
  ChevronRight,
  Clock,
  Lock,
  Plus,
  Shield,
  ShieldOff,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

const STORAGE_KEY_BLOCKED = "focus-mode-blocked-apps";
const STORAGE_KEY_ACTIVE = "focus-mode-active";
const STORAGE_KEY_COOLDOWN = "focus-mode-cooldown-until";
const COOLDOWN_SECONDS = 5 * 60; // 5 minutes

function loadBlockedApps(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_BLOCKED);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveBlockedApps(apps: string[]) {
  localStorage.setItem(STORAGE_KEY_BLOCKED, JSON.stringify(apps));
}

function loadFocusActive(): boolean {
  return localStorage.getItem(STORAGE_KEY_ACTIVE) === "true";
}

function saveFocusActive(active: boolean) {
  localStorage.setItem(STORAGE_KEY_ACTIVE, String(active));
}

function loadCooldownUntil(): number {
  const val = localStorage.getItem(STORAGE_KEY_COOLDOWN);
  return val ? parseInt(val, 10) : 0;
}

function saveCooldownUntil(ts: number) {
  localStorage.setItem(STORAGE_KEY_COOLDOWN, String(ts));
}

type Tab = "status" | "apps";

export function FocusMode({ onClose }: { onClose: () => void }) {
  const [blockedApps, setBlockedApps] = useState<string[]>(loadBlockedApps);
  const [focusActive, setFocusActive] = useState<boolean>(loadFocusActive);
  const [cooldownUntil, setCooldownUntil] = useState<number>(loadCooldownUntil);
  const [cooldownLeft, setCooldownLeft] = useState(0);
  const [newApp, setNewApp] = useState("");
  const [tab, setTab] = useState<Tab>("status");
  const [showConfirmDisable, setShowConfirmDisable] = useState(false);
  const [addError, setAddError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Tick cooldown
  useEffect(() => {
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
      setCooldownLeft(remaining);
    };
    tick();
    tickRef.current = setInterval(tick, 500);
    return () => {
      if (tickRef.current) clearInterval(tickRef.current);
    };
  }, [cooldownUntil]);

  const isInCooldown = cooldownLeft > 0;

  const enableFocus = useCallback(() => {
    setFocusActive(true);
    saveFocusActive(true);
    // Clear any stale cooldown
    saveCooldownUntil(0);
    setCooldownUntil(0);
    setShowConfirmDisable(false);
    setTab("status");
  }, []);

  const requestDisable = useCallback(() => {
    if (isInCooldown) return;
    setShowConfirmDisable(true);
  }, [isInCooldown]);

  const confirmDisable = useCallback(() => {
    const until = Date.now() + COOLDOWN_SECONDS * 1000;
    setCooldownUntil(until);
    saveCooldownUntil(until);
    setFocusActive(false);
    saveFocusActive(false);
    setShowConfirmDisable(false);
  }, []);

  const addApp = useCallback(() => {
    const trimmed = newApp.trim();
    if (!trimmed) return;
    if (blockedApps.some((a) => a.toLowerCase() === trimmed.toLowerCase())) {
      setAddError("Already in list");
      return;
    }
    const updated = [...blockedApps, trimmed];
    setBlockedApps(updated);
    saveBlockedApps(updated);
    setNewApp("");
    setAddError("");
  }, [newApp, blockedApps]);

  const removeApp = useCallback(
    (app: string) => {
      const updated = blockedApps.filter((a) => a !== app);
      setBlockedApps(updated);
      saveBlockedApps(updated);
    },
    [blockedApps],
  );

  const cooldownMins = Math.floor(cooldownLeft / 60);
  const cooldownSecs = cooldownLeft % 60;

  // Progress for cooldown ring (0..1 — decreasing)
  const RING_R = 36;
  const RING_CIRC = 2 * Math.PI * RING_R;
  const cooldownProgress = isInCooldown ? cooldownLeft / COOLDOWN_SECONDS : 0;
  const progressArc = cooldownProgress * RING_CIRC;

  return (
    <div className="focus-panel">
      {/* Header */}
      <header className="focus-header">
        <div className="focus-header-left">
          <div className={`focus-status-dot ${focusActive ? "active" : "inactive"}`} />
          <span className="focus-header-title">Focus Mode</span>
          {focusActive && <span className="focus-active-badge">ACTIVE</span>}
        </div>
        <nav className="focus-tab-nav">
          <button
            className={`focus-tab-btn ${tab === "status" ? "selected" : ""}`}
            onClick={() => setTab("status")}
          >
            Status
          </button>
          <button
            className={`focus-tab-btn ${tab === "apps" ? "selected" : ""}`}
            onClick={() => setTab("apps")}
          >
            Apps
            {blockedApps.length > 0 && (
              <span className="focus-app-count">{blockedApps.length}</span>
            )}
          </button>
        </nav>
        <button className="focus-close-btn" onClick={onClose} aria-label="Close">
          <ArrowLeft size={15} />
          Home
        </button>
      </header>

      <AnimatePresence mode="wait">
        {tab === "status" ? (
          <motion.div
            key="status"
            className="focus-tab-content"
            initial={{ opacity: 0, x: -8 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 8 }}
            transition={{ duration: 0.15 }}
          >
            {/* Big state card */}
            <div className={`focus-state-card ${focusActive ? "focus-on" : "focus-off"}`}>
              <div className="focus-state-icon-wrap">
                {focusActive ? <Shield size={28} /> : <ShieldOff size={28} />}
              </div>
              <div className="focus-state-text">
                <p className="focus-state-title">
                  {focusActive ? "Focus is on" : "Focus is off"}
                </p>
                <p className="focus-state-sub">
                  {focusActive
                    ? `${blockedApps.length} app${blockedApps.length !== 1 ? "s" : ""} blocked`
                    : isInCooldown
                      ? "Cooldown active — cannot re-enable yet"
                      : "No apps are being blocked"}
                </p>
              </div>
            </div>

            {/* Cooldown ring */}
            <AnimatePresence>
              {isInCooldown && (
                <motion.div
                  className="focus-cooldown-block"
                  initial={{ opacity: 0, scale: 0.94 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.94 }}
                  transition={{ duration: 0.2 }}
                >
                  <div className="focus-cooldown-ring-wrap">
                    <svg viewBox="0 0 88 88" className="focus-cooldown-ring">
                      {/* Track */}
                      <circle
                        cx="44"
                        cy="44"
                        r={RING_R}
                        fill="none"
                        stroke="rgba(23,23,23,0.1)"
                        strokeWidth="5"
                      />
                      {/* Progress */}
                      <circle
                        cx="44"
                        cy="44"
                        r={RING_R}
                        fill="none"
                        stroke="rgba(23,23,23,0.82)"
                        strokeWidth="5"
                        strokeLinecap="round"
                        strokeDasharray={`${progressArc} ${RING_CIRC}`}
                        strokeDashoffset={0}
                        style={{
                          transform: "rotate(-90deg)",
                          transformOrigin: "center",
                          transition: "stroke-dasharray 0.5s linear",
                        }}
                      />
                    </svg>
                    <div className="focus-cooldown-label">
                      <Clock size={11} />
                      <span>
                        {String(cooldownMins).padStart(2, "0")}:
                        {String(cooldownSecs).padStart(2, "0")}
                      </span>
                    </div>
                  </div>
                  <div className="focus-cooldown-info">
                    <p className="focus-cooldown-title">Cooldown period</p>
                    <p className="focus-cooldown-desc">
                      You must wait 5 minutes before you can re-enable Focus Mode
                      or disable it again. This prevents impulsive app-switching.
                    </p>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Blocked apps mini-list */}
            {focusActive && blockedApps.length > 0 && (
              <div className="focus-mini-apps">
                <p className="focus-mini-apps-label">
                  <BanIcon size={11} />
                  Blocking
                </p>
                <div className="focus-mini-apps-list">
                  {blockedApps.slice(0, 4).map((app) => (
                    <span key={app} className="focus-mini-app-chip">
                      {app}
                    </span>
                  ))}
                  {blockedApps.length > 4 && (
                    <button
                      className="focus-mini-app-chip focus-mini-more"
                      onClick={() => setTab("apps")}
                    >
                      +{blockedApps.length - 4} more
                      <ChevronRight size={10} />
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Empty state */}
            {focusActive && blockedApps.length === 0 && (
              <div className="focus-empty-hint">
                <AlertTriangle size={14} />
                <span>
                  No apps added yet.{" "}
                  <button
                    className="focus-empty-hint-link"
                    onClick={() => setTab("apps")}
                  >
                    Add apps to block
                  </button>
                </span>
              </div>
            )}

            {/* CTA */}
            <div className="focus-actions">
              {!focusActive ? (
                <button
                  className="focus-enable-btn"
                  onClick={enableFocus}
                  disabled={isInCooldown}
                >
                  <Zap size={15} />
                  {isInCooldown ? "Cooldown active" : "Enable Focus Mode"}
                </button>
              ) : (
                <button
                  className="focus-disable-btn"
                  onClick={requestDisable}
                  disabled={isInCooldown}
                >
                  <Lock size={14} />
                  {isInCooldown ? "Cooldown active" : "Disable Focus Mode"}
                </button>
              )}
            </div>

            {/* Confirm disable */}
            <AnimatePresence>
              {showConfirmDisable && (
                <motion.div
                  className="focus-confirm-overlay"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.15 }}
                  onClick={() => setShowConfirmDisable(false)}
                >
                  <motion.div
                    className="focus-confirm-modal"
                    initial={{ opacity: 0, scale: 0.94, y: 8 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.94, y: 8 }}
                    transition={{ duration: 0.15 }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="focus-confirm-icon">
                      <ShieldOff size={20} />
                    </div>
                    <h3>Disable focus mode?</h3>
                    <p>
                      A 5-minute cooldown will start before you can re-enable or
                      disable again. Are you sure?
                    </p>
                    <div className="focus-confirm-actions">
                      <button
                        className="focus-confirm-cancel"
                        onClick={() => setShowConfirmDisable(false)}
                      >
                        <X size={13} />
                        Cancel
                      </button>
                      <button className="focus-confirm-ok" onClick={confirmDisable}>
                        <CheckCircle2 size={13} />
                        Confirm
                      </button>
                    </div>
                  </motion.div>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        ) : (
          <motion.div
            key="apps"
            className="focus-tab-content"
            initial={{ opacity: 0, x: 8 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -8 }}
            transition={{ duration: 0.15 }}
          >
            {/* Add app row */}
            <div className="focus-add-row">
              <div className={`focus-add-input-wrap ${addError ? "error" : ""}`}>
                <Plus size={13} />
                <input
                  ref={inputRef}
                  className="focus-add-input"
                  placeholder="App name (e.g. Discord, Twitter...)"
                  value={newApp}
                  onChange={(e) => {
                    setNewApp(e.target.value);
                    setAddError("");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") addApp();
                    if (e.key === "Escape") setNewApp("");
                  }}
                  autoComplete="off"
                />
                {addError && <span className="focus-add-error">{addError}</span>}
              </div>
              <button className="focus-add-btn" onClick={addApp} disabled={!newApp.trim()}>
                Add
              </button>
            </div>

            {/* App list */}
            <div className="focus-app-list">
              {blockedApps.length === 0 ? (
                <div className="focus-app-empty">
                  <BanIcon size={22} />
                  <p>No apps blocked yet</p>
                  <p className="focus-app-empty-sub">
                    Add app names above to block them during focus sessions
                  </p>
                </div>
              ) : (
                <AnimatePresence initial={false}>
                  {blockedApps.map((app) => (
                    <motion.div
                      key={app}
                      className="focus-app-row"
                      initial={{ opacity: 0, height: 0, marginBottom: 0 }}
                      animate={{ opacity: 1, height: "auto", marginBottom: 2 }}
                      exit={{ opacity: 0, height: 0, marginBottom: 0 }}
                      transition={{ duration: 0.18 }}
                    >
                      <div className="focus-app-row-left">
                        <div
                          className={`focus-app-indicator ${focusActive ? "blocked" : ""}`}
                        />
                        <span className="focus-app-name">{app}</span>
                      </div>
                      <div className="focus-app-row-right">
                        {focusActive && (
                          <span className="focus-app-status-chip">blocking</span>
                        )}
                        <button
                          className="focus-app-remove"
                          onClick={() => removeApp(app)}
                          aria-label={`Remove ${app}`}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </motion.div>
                  ))}
                </AnimatePresence>
              )}
            </div>

            {blockedApps.length > 0 && (
              <p className="focus-apps-note">
                <Shield size={11} />
                {focusActive
                  ? "These apps are currently being blocked."
                  : "These apps will be blocked when Focus Mode is enabled."}
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
