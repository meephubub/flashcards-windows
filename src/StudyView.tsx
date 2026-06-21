import { AnimatePresence, motion } from "framer-motion";
import { ArrowLeft, CheckCircle2 } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import {
  KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import remarkMaths from "remark-math";
import { Card as FsrsCard, Rating } from "ts-fsrs";
import {
  CardProgressRow,
  fsrsCardToState,
  formatNextDueLabel,
  previewIntervals,
  progressToFsrsCard,
  reviewCard,
} from "./lib/fsrs";

export type StudyCard = {
  id: string;
  front: string;
  back: string;
  front_img_url?: string | null;
  back_img_url?: string | null;
};

type StudyDeckMeta = {
  totalCards: number;
  nextDue: Date | null;
};

const STUDY_SESSION_MINUTES = 25;

type StudyCardEditorPayload = {
  id?: string;
  front: string;
  back: string;
};

type StudyCardEditorSubmitPayload = StudyCardEditorPayload & {
  token: string;
};

type StudyViewProps = {
  deckName: string;
  cards: StudyCard[];
  deckMeta?: StudyDeckMeta;
  progressByCardId: Map<string, CardProgressRow>;
  onSaveProgress: (
    cardId: string,
    fsrsState: ReturnType<typeof fsrsCardToState>,
    dueDate: string,
  ) => Promise<void>;
  onSaveCard?: (payload: StudyCardEditorPayload) => Promise<StudyCard | void>;
  onExit: () => void;
  onContinueStudy?: () => void;
};

function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="study-kbd">{children}</kbd>;
}

function MarkdownContent({ children }: { children: string }) {
  return (
    <div className="study-markdown markdown-body">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks, remarkMaths]}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

function formatSessionTime(seconds: number) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

type CardEditorMode = "add" | "edit";

export function StudyView({
  deckName,
  cards,
  deckMeta,
  progressByCardId,
  onSaveProgress,
  onSaveCard,
  onExit,
  onContinueStudy,
}: StudyViewProps) {
  const [phase, setPhase] = useState<"main" | "review" | "done">("main");
  const [endReason, setEndReason] = useState<"complete" | "time">("complete");
  const [reviewQueue, setReviewQueue] = useState<StudyCard[]>([]);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [goodFlash, setGoodFlash] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(STUDY_SESSION_MINUTES * 60);
  const [cardsRemainingAtEnd, setCardsRemainingAtEnd] = useState(0);
  const sessionSnapshotRef = useRef({
    phase: "main" as "main" | "review" | "done",
    index: 0,
    reviewQueue: [] as StudyCard[],
    cards: [] as StudyCard[],
  });

  const [fsrsByCard, setFsrsByCard] = useState(() => {
    const map = new Map<string, FsrsCard>();
    for (const card of cards) {
      map.set(
        card.id,
        progressToFsrsCard(progressByCardId.get(String(card.id))),
      );
    }
    return map;
  });

  // Use the session snapshot (`cards`) for main-phase navigation. Re-filtering by
  // due status during the session shrinks the queue and skips cards after each rating.
  const activeQueue = phase === "review" ? reviewQueue : cards;
  const currentCard = activeQueue[index] ?? null;

  sessionSnapshotRef.current = { phase, index, reviewQueue, cards };

  const intervals = useMemo(() => {
    if (!currentCard) return { again: "—", good: "—" };
    const fsrsCard = fsrsByCard.get(currentCard.id) ?? progressToFsrsCard(null);
    return previewIntervals(fsrsCard);
  }, [currentCard, fsrsByCard]);

  const finishSession = useCallback(
    (reason: "complete" | "time" = "complete") => {
      setEndReason(reason);
      setPhase("done");
      setRevealed(false);
    },
    [],
  );

  useEffect(() => {
    if (phase === "done" || cards.length === 0) return;

    const interval = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          const snapshot = sessionSnapshotRef.current;
          const remaining =
            snapshot.phase === "review"
              ? snapshot.reviewQueue.length - snapshot.index
              : snapshot.cards.length - snapshot.index;
          setCardsRemainingAtEnd(Math.max(0, remaining));
          finishSession("time");
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => window.clearInterval(interval);
  }, [cards.length, finishSession, phase]);

  const advanceAfterRating = useCallback(
    (rating: Rating.Again | Rating.Good, mistakes: StudyCard[]) => {
      setRevealed(false);
      const queue = phase === "review" ? mistakes : cards;
      const atEnd = index + 1 >= queue.length;

      if (!atEnd) {
        setIndex((i) => i + 1);
        return;
      }

      if (phase === "main") {
        if (mistakes.length > 0) {
          setPhase("review");
          setIndex(0);
        } else {
          finishSession();
        }
        return;
      }

      if (rating === Rating.Again) {
        setIndex(Math.max(0, mistakes.length - 1));
        return;
      }

      finishSession();
    },
    [cards, finishSession, index, phase],
  );

  const persistRating = useCallback(
    async (rating: Rating.Again | Rating.Good) => {
      if (!currentCard) return;

      const now = new Date();
      const fsrsCard =
        fsrsByCard.get(currentCard.id) ?? progressToFsrsCard(null);
      const result = reviewCard(fsrsCard, rating, now);

      setFsrsByCard((prev) => {
        const next = new Map(prev);
        next.set(currentCard.id, result.card);
        return next;
      });

      await onSaveProgress(
        currentCard.id,
        fsrsCardToState(result.card),
        result.card.due.toISOString(),
      );

      let mistakes = reviewQueue;
      if (rating === Rating.Again) {
        if (phase === "review") {
          mistakes = [
            ...reviewQueue.filter((c) => c.id !== currentCard.id),
            currentCard,
          ];
        } else if (!reviewQueue.some((c) => c.id === currentCard.id)) {
          mistakes = [...reviewQueue, currentCard];
        }
        setReviewQueue(mistakes);
      }

      if (rating === Rating.Good) {
        setGoodFlash(true);
        setTimeout(() => {
          setGoodFlash(false);
          advanceAfterRating(rating, mistakes);
        }, 420);
      } else {
        advanceAfterRating(rating, mistakes);
      }
    },
    [
      advanceAfterRating,
      currentCard,
      fsrsByCard,
      onSaveProgress,
      phase,
      reviewQueue,
    ],
  );

  const reveal = useCallback(() => setRevealed(true), []);

  const openEditor = useCallback(
    async (mode: CardEditorMode) => {
      if (!onSaveCard) return;
      const card = mode === "edit" ? currentCard : null;
      if (mode === "edit" && !card) return;

      const token =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const payload = {
        token,
        mode,
        id: card?.id,
        front: card?.front ?? "",
        back: card?.back ?? "",
      };
      window.localStorage.setItem(
        `study-card-editor:${token}`,
        JSON.stringify(payload),
      );

      await invoke("open_study_card_editor", { token, mode });
    },
    [currentCard, onSaveCard],
  );

  useEffect(() => {
    if (!onSaveCard) return;
    let unlisten: (() => void) | undefined;
    listen<StudyCardEditorSubmitPayload>(
      "study-card-editor-submit",
      async (event) => {
        const { token, ...payload } = event.payload;
        const front = payload.front.trim();
        const back = payload.back.trim();
        if (!front || !back) {
          await emit("study-card-editor-result", {
            token,
            ok: false,
            error: "Front and back are required.",
          });
          return;
        }

        try {
          await onSaveCard({ ...payload, front, back });
          await emit("study-card-editor-result", { token, ok: true });
        } catch (error) {
          await emit("study-card-editor-result", {
            token,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    ).then((dispose) => {
      unlisten = dispose;
    });

    return () => {
      unlisten?.();
    };
  }, [onSaveCard]);

  const handleEditorShortcut = useCallback(
    (event: KeyboardEvent) => {
      if (event.ctrlKey && event.key.toLowerCase() === "a") {
        event.preventDefault();
        void openEditor("add");
        return true;
      }

      if (event.ctrlKey && event.key.toLowerCase() === "e") {
        event.preventDefault();
        void openEditor("edit");
        return true;
      }

      return false;
    },
    [openEditor],
  );

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onExit();
        return;
      }

      if (handleEditorShortcut(event)) return;

      if (phase === "done" || cards.length === 0 || !currentCard) return;

      if (!revealed) {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          reveal();
        }
        return;
      }

      if (event.key === "1") {
        event.preventDefault();
        void persistRating(Rating.Again);
      } else if (event.key === " ") {
        event.preventDefault();
        void persistRating(Rating.Good);
      }
    };

    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [
    cards.length,
    currentCard,
    handleEditorShortcut,
    onExit,
    persistRating,
    phase,
    reveal,
    revealed,
  ]);

  const handleStudyKey = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onExit();
    }
  };

  const progressLabel =
    phase === "review"
      ? `${reviewQueue.length - index} left`
      : `${cards.length - index} left`;

  if (cards.length === 0) {
    const totalCards = deckMeta?.totalCards ?? 0;
    const nextDueLabel = deckMeta?.nextDue
      ? formatNextDueLabel(deckMeta.nextDue)
      : null;

    return (
      <div className="study-view study-view--empty" onKeyDown={handleStudyKey}>
        <header className="study-header">
          <span className="study-deck-name">{deckName}</span>
        </header>

        <div className="study-empty">
          <div className="study-empty-icon">
            <CheckCircle2 size={36} strokeWidth={1.5} />
          </div>
          <p className="study-empty-title">All caught up</p>
          <p className="study-empty-sub">
            {totalCards > 0
              ? `No cards due right now in this deck (${totalCards} total).`
              : "This deck has no cards yet."}
          </p>
          {nextDueLabel && (
            <p className="study-empty-next">Next review {nextDueLabel}</p>
          )}
          <button type="button" className="study-show-btn" onClick={onExit}>
            Back to decks
          </button>
        </div>

        <footer className="study-footer">
          <Kbd>esc</Kbd>
          <span>Back</span>
        </footer>
      </div>
    );
  }

  if (phase === "done") {
    const timedBreak = endReason === "time";
    const canContinue = timedBreak && Boolean(onContinueStudy);

    return (
      <div className="study-view study-view--done" onKeyDown={handleStudyKey}>
        <div className="study-done">
          <p className="study-done-title">
            {timedBreak ? "Time for a break" : "Session complete"}
          </p>
          <p className="study-done-sub">
            {timedBreak
              ? `${STUDY_SESSION_MINUTES}-minute session finished · ${deckName}`
              : deckName}
          </p>
          {timedBreak && cardsRemainingAtEnd > 0 && (
            <p className="study-done-remaining">
              {cardsRemainingAtEnd} card{cardsRemainingAtEnd === 1 ? "" : "s"}{" "}
              left for next session
            </p>
          )}
          <div className="study-done-actions">
            {canContinue && (
              <button
                type="button"
                className="study-show-btn"
                onClick={onContinueStudy}
              >
                Study another {STUDY_SESSION_MINUTES} min
              </button>
            )}
            <button
              type="button"
              className={`study-show-btn${canContinue ? " study-show-btn--secondary" : ""}`}
              onClick={onExit}
            >
              {timedBreak ? "Take a break" : "Done"}
            </button>
          </div>
        </div>
        <footer className="study-footer">
          <Kbd>esc</Kbd>
          <span>Close</span>
        </footer>
      </div>
    );
  }

  return (
    <div className="study-view" onKeyDown={handleStudyKey}>
      <header className="study-header">
        <span className="study-deck-name">{deckName}</span>
        {phase === "review" && (
          <span className="study-phase-badge">Review</span>
        )}
        <span className="study-session-timer">
          {formatSessionTime(secondsLeft)}
        </span>
        <span className="study-progress">{progressLabel}</span>
      </header>

      <div className={`study-stage${goodFlash ? " study-stage--good" : ""}`}>
        {goodFlash && <div className="study-good-ripple" />}
        <AnimatePresence mode="wait">
          {!revealed ? (
            <motion.div
              key={`front-${currentCard?.id}-${index}`}
              className="study-card study-card--front"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            >
              {currentCard && (
                <>
                  <MarkdownContent>{currentCard.front}</MarkdownContent>
                  {currentCard.front_img_url && (
                    <img
                      className="study-img"
                      src={currentCard.front_img_url}
                      alt=""
                    />
                  )}
                </>
              )}
            </motion.div>
          ) : (
            <motion.div
              key={`back-${currentCard?.id}-${index}`}
              className="study-card study-card--revealed"
              initial={{ opacity: 0, y: 12 }}
              animate={
                goodFlash
                  ? { opacity: 1, y: 0, scale: [1, 1.018, 1] }
                  : { opacity: 1, y: 0 }
              }
              exit={{ opacity: 0 }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            >
              {currentCard && (
                <>
                  <div className="study-front-recap">
                    <MarkdownContent>{currentCard.front}</MarkdownContent>
                  </div>
                  <hr className="study-divider" />
                  <div className="study-back-content">
                    <MarkdownContent>{currentCard.back}</MarkdownContent>
                    {currentCard.back_img_url && (
                      <img
                        className="study-img"
                        src={currentCard.back_img_url}
                        alt=""
                      />
                    )}
                  </div>
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <div className="study-controls">
        <AnimatePresence mode="wait" initial={false}>
          {!revealed ? (
            <motion.div
              key="show-controls"
              className="study-controls-inner"
              initial={{ opacity: 0, scale: 0.92 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.92, y: 4 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            >
              <Kbd>space</Kbd>
              <button type="button" className="study-show-btn" onClick={reveal}>
                Show
              </button>
            </motion.div>
          ) : (
            <motion.div
              key="grade-controls"
              className="study-grade-row"
              initial={{ opacity: 0, scale: 0.92, y: -4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.92 }}
              transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            >
              <motion.div
                className="study-grade-col"
                initial={{ opacity: 0, x: 12 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{
                  delay: 0.06,
                  duration: 0.22,
                  ease: [0.22, 1, 0.36, 1],
                }}
              >
                <Kbd>1</Kbd>
                <button
                  type="button"
                  className="study-grade-btn study-grade-btn--again"
                  onClick={() => void persistRating(Rating.Again)}
                >
                  Again
                  <span className="study-interval">{intervals.again}</span>
                </button>
              </motion.div>
              <motion.div
                className="study-grade-col"
                initial={{ opacity: 0, x: -12 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{
                  delay: 0.1,
                  duration: 0.22,
                  ease: [0.22, 1, 0.36, 1],
                }}
              >
                <Kbd>space</Kbd>
                <button
                  type="button"
                  className={`study-grade-btn study-grade-btn--good${goodFlash ? " study-grade-btn--flash" : ""}`}
                  onClick={() => void persistRating(Rating.Good)}
                >
                  Good
                  <span className="study-interval">{intervals.good}</span>
                </button>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <footer className="study-footer">
        <button type="button" className="study-back-link" onClick={onExit}>
          <ArrowLeft size={14} />
          Exit
        </button>
        <div className="study-footer-shortcuts">
          {onSaveCard && <></>}
          <Kbd>esc</Kbd>
          <span>Exit</span>
        </div>
      </footer>
    </div>
  );
}
