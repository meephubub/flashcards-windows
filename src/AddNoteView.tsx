import { useCallback, useEffect, useRef, useState } from "react";
import { NoteMdEditor } from "./NoteMdEditor";
import { buildNoteMarkdown, extractNoteTitle } from "./note-markdown";

export type NoteEditorPayload = {
  id?: string;
  title: string;
  content: string;
  category: string;
  project: string;
  is_starred: boolean;
  status?: string | null;
};

export type NoteEditorInitial = {
  id: string;
  title: string;
  content: string;
  category: string;
  project: string;
  is_starred: boolean;
  status?: string | null;
};

type AddNoteViewProps = {
  initialNote?: NoteEditorInitial | null;
  onClose: () => void;
  onSave: (payload: NoteEditorPayload) => Promise<string | undefined>;
};

const AUTOSAVE_MS = 900;

export function AddNoteView({
  initialNote,
  onClose,
  onSave,
}: AddNoteViewProps) {
  const [content, setContent] = useState(() =>
    buildNoteMarkdown(initialNote?.title ?? "", initialNote?.content ?? ""),
  );
  const [noteId, setNoteId] = useState<string | undefined>(initialNote?.id);
  const [error, setError] = useState<string | null>(null);
  const skipNextAutosave = useRef(true);
  const savingRef = useRef(false);
  const editorKeyRef = useRef(initialNote?.id ?? `draft-${crypto.randomUUID()}`);
  const editorKey = editorKeyRef.current;

  const persist = useCallback(async () => {
    if (savingRef.current) return;

    const trimmedTitle = extractNoteTitle(content);
    if (!trimmedTitle) return;

    savingRef.current = true;
    setError(null);

    try {
      const savedId = await onSave({
        id: noteId,
        title: trimmedTitle,
        content,
        category: initialNote?.category ?? "General",
        project: initialNote?.project ?? "default",
        is_starred: initialNote?.is_starred ?? false,
        status: initialNote?.status ?? null,
      });

      if (savedId && savedId !== noteId) {
        setNoteId(savedId);
      }
    } catch (saveError) {
      setError(
        saveError instanceof Error ? saveError.message : "Failed to save note.",
      );
    } finally {
      savingRef.current = false;
    }
  }, [content, initialNote, noteId, onSave]);

  useEffect(() => {
    if (skipNextAutosave.current) {
      skipNextAutosave.current = false;
      return;
    }

    const timer = window.setTimeout(() => {
      void persist();
    }, AUTOSAVE_MS);

    return () => window.clearTimeout(timer);
  }, [content, persist]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "s") {
        event.preventDefault();
        void persist();
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose, persist]);

  return (
    <div className="note-editor">
      {error && <p className="note-editor-error">{error}</p>}
      <div className="note-editor-body">
        <NoteMdEditor
          editorKey={editorKey}
          markdown={content}
          onChange={setContent}
        />
      </div>
    </div>
  );
}
