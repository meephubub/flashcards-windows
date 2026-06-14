'use client';

import { AIPlugin } from '@platejs/ai/react';

import { aiChatPlugin } from '@/components/ai-kit';
import { CursorOverlayKit } from '@/components/cursor-overlay-kit';
import { AILeaf } from '@/components/ui/ai-node';

export const NoteAiKit = [
  ...CursorOverlayKit,
  AIPlugin.withComponent(AILeaf),
  aiChatPlugin,
];
