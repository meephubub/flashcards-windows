'use client';

import { CsvPlugin } from '@platejs/csv';
import { KEYS, TrailingBlockPlugin } from 'platejs';

import { AlignKit } from '@/components/align-kit';
import { AutoformatKit } from '@/components/autoformat-kit';
import { BasicBlocksKit } from '@/components/basic-blocks-kit';
import { BasicMarksKit } from '@/components/basic-marks-kit';
import { BlockMenuKit } from '@/components/block-menu-kit';
import { BlockPlaceholderKit } from '@/components/block-placeholder-kit';
import { CalloutKit } from '@/components/callout-kit';
import { ColumnKit } from '@/components/column-kit';
import { DateKit } from '@/components/date-kit';
import { DndKit } from '@/components/dnd-kit';
import { FloatingToolbarNoteKit } from '@/components/floating-toolbar-note-kit';
import { NoteAiKit } from '@/components/note-ai-kit';
import { ListKit as ListClassicKit } from '@/components/list-classic-kit';
import { LinkKit } from '@/components/link-kit';
import { MarkdownKit } from '@/components/markdown-kit';
import { MathKit } from '@/components/math-kit';
import { MediaKit } from '@/components/media-kit';
import { SlashKit } from '@/components/slash-kit';
import { TableKit } from '@/components/table-kit';
import { TocKit } from '@/components/toc-kit';
import { BlockPlaceholderPlugin } from 'platejs/react';

const NoteBlockPlaceholderKit = [
  BlockPlaceholderPlugin.configure({
    options: {
      className:
        'before:absolute before:cursor-text before:text-muted-foreground/50 before:content-[attr(placeholder)]',
      placeholders: {
        [KEYS.h1]: 'Untitled',
        [KEYS.p]: 'Write, or type / for commands…',
      },
      query: ({ path }) => path.length === 1,
    },
  }),
];

export const NoteEditorKit = [
  ...BasicBlocksKit,
  ...CalloutKit,
  ...ColumnKit,
  ...DateKit,
  ...MathKit,
  ...LinkKit,
  ...ListClassicKit,
  ...MediaKit,
  ...TableKit,
  ...TocKit,
  ...BasicMarksKit,
  ...AlignKit,
  ...AutoformatKit,
  ...BlockMenuKit,
  ...NoteBlockPlaceholderKit,
  ...SlashKit,
  ...DndKit,
  ...FloatingToolbarNoteKit,
  ...NoteAiKit,
  CsvPlugin,
  ...MarkdownKit,
  TrailingBlockPlugin,
];
