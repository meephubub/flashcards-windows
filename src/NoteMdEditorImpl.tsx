import { MarkdownPlugin } from "@platejs/markdown";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { Plate, usePlateEditor } from "platejs/react";
import { useCallback } from "react";
import { Toaster } from "sonner";

import { NoteEditorKit } from "@/components/editor/plugins/note-editor-kit";
import { Editor, EditorContainer } from "@/components/ui/editor";

type NoteMdEditorImplProps = {
  markdown: string;
  onChange: (value: string) => void;
  editorKey: string;
};

function normalizeNoteMarkdown(markdown: string): string {
  const trimmed = markdown.trim();
  return trimmed || "# \n\n";
}

export function NoteMdEditorImpl({
  markdown,
  onChange,
  editorKey,
}: NoteMdEditorImplProps) {
  const editor = usePlateEditor(
    {
      id: editorKey,
      plugins: NoteEditorKit,
      value: (plateEditor) => {
        try {
          return plateEditor
            .getApi(MarkdownPlugin)
            .markdown.deserialize(normalizeNoteMarkdown(markdown));
        } catch {
          return [{ type: "h1", children: [{ text: "" }] }];
        }
      },
    },
    [editorKey],
  );

  const handleChange = useCallback(() => {
    const next = editor.getApi(MarkdownPlugin).markdown.serialize();
    onChange(next);
  }, [editor, onChange]);

  return (
    <TooltipPrimitive.Provider delayDuration={200}>
      <div className="note-plate-editor-root">
        <Plate editor={editor} onChange={handleChange}>
          <EditorContainer className="note-plate-editor-container">
            <Editor
              variant="none"
              className="note-plate-editor"
              autoFocus
            />
          </EditorContainer>
        </Plate>
        <Toaster position="bottom-right" richColors closeButton />
      </div>
    </TooltipPrimitive.Provider>
  );
}
