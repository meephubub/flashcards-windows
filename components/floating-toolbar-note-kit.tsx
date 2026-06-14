'use client';

import { createPlatePlugin } from 'platejs/react';

import { FloatingToolbar } from '@/components/ui/floating-toolbar';
import { FloatingToolbarNoteButtons } from '@/components/ui/floating-toolbar-note-buttons';

export const FloatingToolbarNoteKit = [
  createPlatePlugin({
    key: 'floating-toolbar',
    render: {
      afterEditable: () => (
        <FloatingToolbar>
          <FloatingToolbarNoteButtons />
        </FloatingToolbar>
      ),
    },
  }),
];
