import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { AnimatePresence, motion } from "framer-motion";
import {
  Bold,
  ChevronDown,
  Code2,
  Eye,
  Italic,
  LayoutTemplate,
  Plus,
  Sigma,
  SquareFunction,
  X,
} from "lucide-react";
import {
  KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

type EditorMode = "add" | "edit";
type FieldName = "front" | "back";

type EditorPayload = {
  token: string;
  mode: EditorMode;
  id?: string;
  front: string;
  back: string;
};

type EditorResult = {
  token: string;
  ok: boolean;
  error?: string;
};

const FORMAT_ACTIONS = [
  { id: "bold", label: "Bold", icon: Bold, marker: "**" },
  { id: "italic", label: "Italic", icon: Italic, marker: "*" },
  { id: "code", label: "Code", icon: Code2, marker: "`" },
  { id: "math", label: "Math", icon: Sigma, marker: "$" },
  { id: "block", label: "Formula", icon: SquareFunction, marker: "$$" },
] as const;

function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="study-editor-kbd">{children}</kbd>;
}

function readPayload(): EditorPayload {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("token") ?? "";
  const stored = window.localStorage.getItem(`study-card-editor:${token}`);
  if (!stored) {
    return { token, mode: "add", front: "", back: "" };
  }

  try {
    return JSON.parse(stored) as EditorPayload;
  } catch {
    return { token, mode: "add", front: "", back: "" };
  }
}

function wrapSelection(
  value: string,
  start: number,
  end: number,
  marker: string,
) {
  const selection = value.slice(start, end);
  const nextSelection = selection || "text";
  const next =
    value.slice(0, start) +
    marker +
    nextSelection +
    marker +
    value.slice(end);

  return {
    next,
    selectionStart: start + marker.length,
    selectionEnd: start + marker.length + nextSelection.length,
  };
}

export function StudyCardEditorWindow() {
  const initial = useMemo(readPayload, []);
  const [front, setFront] = useState(initial.front);
  const [back, setBack] = useState(initial.back);
  const [activeField, setActiveField] = useState<FieldName>("front");
  const [toolbarVisible, setToolbarVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const frontRef = useRef<HTMLTextAreaElement | null>(null);
  const backRef = useRef<HTMLTextAreaElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  const modeLabel = initial.mode === "edit" ? "Edit card" : "Add card";

  useEffect(() => {
    const timer = window.setTimeout(() => frontRef.current?.focus(), 60);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<EditorResult>("study-card-editor-result", async (event) => {
      if (event.payload.token !== initial.token) return;
      if (event.payload.ok) {
        window.localStorage.removeItem(`study-card-editor:${initial.token}`);
        await getCurrentWindow().close();
        return;
      }

      setError(event.payload.error ?? "Could not save this card.");
      setSaving(false);
    }).then((dispose) => {
      unlisten = dispose;
    });

    return () => {
      unlisten?.();
    };
  }, [initial.token]);

  const activeTextarea = () =>
    activeField === "front" ? frontRef.current : backRef.current;

  const updateActiveValue = (next: string) => {
    if (activeField === "front") {
      setFront(next);
    } else {
      setBack(next);
    }
  };

  const applyFormat = useCallback(
    (marker: string) => {
      const textarea = activeTextarea();
      if (!textarea) return;

      const { selectionStart, selectionEnd } = textarea;
      const value = activeField === "front" ? front : back;
      const formatted = wrapSelection(value, selectionStart, selectionEnd, marker);
      updateActiveValue(formatted.next);

      requestAnimationFrame(() => {
        textarea.focus();
        textarea.setSelectionRange(
          formatted.selectionStart,
          formatted.selectionEnd,
        );
      });
    },
    [activeField, back, front],
  );

  const submit = useCallback(async () => {
    if (saving) return;
    const trimmedFront = front.trim();
    const trimmedBack = back.trim();
    if (!trimmedFront || !trimmedBack) {
      setError("Front and back are required.");
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await invoke("bounce_study_card_editor", { token: initial.token });
    } catch {
      // The save should continue even if the native size pulse is unavailable.
    }
    await emit("study-card-editor-submit", {
      token: initial.token,
      id: initial.id,
      front: trimmedFront,
      back: trimmedBack,
    });
  }, [back, front, initial.id, initial.token, saving]);

  const close = useCallback(async () => {
    if (saving) return;
    window.localStorage.removeItem(`study-card-editor:${initial.token}`);
    await getCurrentWindow().close();
  }, [initial.token, saving]);

  const handleKey = (event: ReactKeyboardEvent) => {
    if (event.key === "Enter" && event.ctrlKey) {
      event.preventDefault();
      void submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      void close();
    }
  };

  const handleFocus = (field: FieldName) => {
    setActiveField(field);
    setToolbarVisible(true);
  };

  const handleBlur = (event: React.FocusEvent<HTMLTextAreaElement>) => {
    if (toolbarRef.current?.contains(event.relatedTarget as Node | null)) return;
    setToolbarVisible(false);
  };

  return (
    <main className="study-card-editor-window">
      <header className="study-editor-titlebar" data-tauri-drag-region>
        <div>
          <span>{modeLabel}</span>
          <strong>Basic</strong>
        </div>
        <button type="button" onClick={() => void close()} aria-label="Close">
          <X size={16} />
        </button>
      </header>

      <form
        className="study-card-editor study-card-editor--window"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <button type="button" className="study-editor-eye" aria-label="Preview">
          <Eye size={17} strokeWidth={1.8} />
        </button>

        <section className="study-editor-pane">
          <label htmlFor="study-editor-front">Front</label>
          <textarea
            ref={frontRef}
            id="study-editor-front"
            value={front}
            placeholder="Front..."
            onChange={(event) => setFront(event.target.value)}
            onFocus={() => handleFocus("front")}
            onBlur={handleBlur}
            onKeyDown={handleKey}
          />
        </section>

        <AnimatePresence>
          {toolbarVisible && (
            <motion.div
              ref={toolbarRef}
              className="study-editor-toolbar"
              initial={{ opacity: 0, y: -8, scale: 0.96, filter: "blur(6px)" }}
              animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, y: -6, scale: 0.96, filter: "blur(6px)" }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            >
              {FORMAT_ACTIONS.map((action) => {
                const Icon = action.icon;
                return (
                  <button
                    key={action.id}
                    type="button"
                    title={action.label}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => applyFormat(action.marker)}
                  >
                    <Icon size={17} />
                  </button>
                );
              })}
            </motion.div>
          )}
        </AnimatePresence>

        <section className="study-editor-pane study-editor-pane--back">
          <label htmlFor="study-editor-back">Back</label>
          <textarea
            ref={backRef}
            id="study-editor-back"
            value={back}
            placeholder="Back..."
            onChange={(event) => setBack(event.target.value)}
            onFocus={() => handleFocus("back")}
            onBlur={handleBlur}
            onKeyDown={handleKey}
          />
        </section>

        <footer className="study-editor-bottom">
          <button type="button" className="study-editor-tag">
            <Plus size={14} />
            tag
          </button>
          <div className="study-editor-actions">
            {error && <span className="study-editor-error">{error}</span>}
            <button type="submit" className="study-editor-submit">
              {saving ? "Saving..." : initial.mode === "edit" ? "Save" : "Add"}
              <span>
                <Kbd>ctrl</Kbd>
                <Kbd>enter</Kbd>
              </span>
            </button>
            <button type="button" className="study-editor-type">
              <LayoutTemplate size={17} />
              Basic
              <ChevronDown size={14} />
            </button>
          </div>
        </footer>
      </form>
    </main>
  );
}
