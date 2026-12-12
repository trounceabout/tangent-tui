// src/detail-view.tsx
// The detail screen: replaces the list while open. A pinned header (id, title,
// status, priority, estimate, due date, assignee, project, labels), a scrolling
// body (a DESCRIPTION panel and a COMMENTS panel), and a footer. It loads its own data.
//
// The comments panel folds (c), and so does each thread (tab / ⇧tab pick a thread,
// enter folds it). The lines themselves are built in detail.ts (buildDetailLines).

import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { Key } from "ink";
import { expandBurst } from "./keys.ts";
import { WHEEL_LINES, useMouse } from "./mouse-context.ts";
import { getAuthHeader } from "./auth/app-session.ts";
import { cleanText, formatDue, formatEstimate, isFinished } from "./linear.ts";
import type { Issue } from "./linear.ts";
import { buildDetailLines, clickTarget, fetchIssueDetail, lineSegments, wrapText } from "./detail.ts";
import type { IssueDetail, Segment } from "./detail.ts";
import { PriorityGlyph, fitLabels } from "./components.tsx";
import { openInBrowser } from "./open.ts";
import type { EditKind } from "./edit.ts";
import { PANEL_ACCENT } from "./theme.ts";

const PRIORITY_NAMES = ["No priority", "Urgent", "High", "Medium", "Low"];
const MAX_TITLE_LINES = 3;
const FOOTER_HEIGHT = 2; // one line of key hints + one status line (the rest is in the ? help)

// What we know about loading this issue's details.
type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; detail: IssueDetail };

// How each piece of a body line is styled (the pieces come from lineSegments).
// Borders and tree lines stay dim so the text stands out; the accent is used only for
// the selected thread's bar, so the heavy accent border stays unique to floating panels.
function SegmentText({ segment }: { segment: Segment }) {
  switch (segment.role) {
    case "frame":
    case "gutter":
    case "note":
      return <Text dimColor>{segment.text}</Text>;
    case "title":
      return <Text bold>{segment.text}</Text>;
    case "mark":
      return <Text color={PANEL_ACCENT}>{segment.text}</Text>;
    case "content":
      return (
        <Text bold={segment.bold} dimColor={segment.dim}>
          {segment.text}
        </Text>
      );
  }
}

export function DetailView({
  issue,
  onClose,
  onEdit,
  onHelp,
  inputActive,
  notice,
}: {
  issue: Issue;
  onClose: () => void;
  onEdit: (kind: EditKind) => void; // opens the edit panel (it confirms before changing anything)
  onHelp: () => void; // opens the ? help panel
  inputActive: boolean; // false while the edit panel is open on top, so keys go to the panel only
  notice: string | null; // a confirmation to show in the footer, e.g. after a change
}) {
  const { columns, rows } = useWindowSize();
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [top, setTop] = useState(0); // index of the first visible body line
  // What the reader has folded or picked. Starts open every time (not saved).
  const [commentsOpen, setCommentsOpen] = useState(true);
  const [foldedThreads, setFoldedThreads] = useState<ReadonlySet<string>>(new Set());
  const [selectedThread, setSelectedThread] = useState<string | null>(null);
  // Set by the KEYBOARD (tab, c) to ask for the picked thread to be scrolled into view.
  // A click never sets it: the line you clicked is already on screen, and jumping away
  // from under the pointer would be disorienting.
  const revealRef = useRef(false);

  // Fetch this issue's description + comments when the view opens. `cancelled`
  // stops a slow reply from updating the screen after we've already closed.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const detail = await fetchIssueDetail(await getAuthHeader(), issue.identifier);
        if (!cancelled) setLoad({ status: "ready", detail });
      } catch (err) {
        if (!cancelled) setLoad({ status: "error", message: cleanText(err instanceof Error ? err.message : String(err)) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [issue.identifier]);

  // --- Layout ---------------------------------------------------------------
  const innerWidth = Math.max(10, columns - 2); // 1 column of padding each side

  // Title wrapped to at most MAX_TITLE_LINES lines (the last gets an ellipsis).
  const titleLines = useMemo(() => {
    const wrapped = wrapText(issue.title, innerWidth);
    if (wrapped.length <= MAX_TITLE_LINES) return wrapped;
    const kept = wrapped.slice(0, MAX_TITLE_LINES);
    kept[MAX_TITLE_LINES - 1] = `${(kept[MAX_TITLE_LINES - 1] ?? "").slice(0, -1)}…`;
    return kept;
  }, [issue.title, innerWidth]);

  // Header = id line + title + 3 meta lines + a blank line (the panels below have their
  // own borders, so a divider here would double up).
  const headerHeight = 1 + titleLines.length + 3 + 1;
  const bodyHeight = Math.max(1, rows - headerHeight - FOOTER_HEIGHT);

  // The wrapped body. Recomputed only when the data, the width or a fold changes.
  const { lines, threadStart } = useMemo(
    () =>
      load.status === "ready"
        ? buildDetailLines(load.detail, innerWidth, { commentsOpen, foldedThreads, selectedThread })
        : { lines: [], threadStart: new Map<string, number>() },
    [load, innerWidth, commentsOpen, foldedThreads, selectedThread],
  );
  const threads = load.status === "ready" ? load.detail.threads : [];
  const maxTop = Math.max(0, lines.length - bodyHeight);
  const shownTop = Math.min(top, maxTop); // clamp (e.g. after a resize)

  // --- Keys -----------------------------------------------------------------
  const scrollTo = (next: number) => setTop(Math.max(0, Math.min(maxTop, next)));
  // Relative moves use the functional form `setTop(t => ...)`, which always starts
  // from the LATEST value. Reading `shownTop` here instead would use the value from
  // the render this handler was created in, so several quick key presses (or a held
  // key) would each start from the same old position and lose steps.
  const scrollBy = (delta: number) => setTop((t) => Math.max(0, Math.min(maxTop, Math.min(t, maxTop) + delta)));
  const page = Math.max(1, bodyHeight - 1);

  // tab / ⇧tab: move the thread cursor (stops at the first and last thread). A folded
  // comments panel opens first, since a cursor on hidden threads would be invisible.
  const moveThread = (step: 1 | -1) => {
    if (threads.length === 0) return;
    revealRef.current = true;
    setCommentsOpen(true);
    const at = threads.findIndex((t) => t.id === selectedThread);
    const next = at === -1 ? (step === 1 ? 0 : threads.length - 1) : Math.max(0, Math.min(threads.length - 1, at + step));
    setSelectedThread(threads[next]?.id ?? null);
  };
  // enter (or a click on a thread's first line): fold / unfold a thread. Only threads
  // with replies fold (● has none).
  const toggleThread = (id = selectedThread) => {
    const thread = threads.find((t) => t.id === id);
    if (!commentsOpen || !thread || thread.replies.length === 0) return;
    setFoldedThreads((folded) => {
      const next = new Set(folded);
      if (next.has(thread.id)) next.delete(thread.id);
      else next.add(thread.id);
      return next;
    });
  };

  // After the cursor moves, scroll just far enough to show the selected thread: all of
  // it if it fits, otherwise its first line at the top. Runs after the render, so it
  // reads the line positions of the panel as it is NOW (it may have just opened).
  useEffect(() => {
    if (!revealRef.current) return; // only the keyboard asks for this (see revealRef)
    revealRef.current = false;
    if (selectedThread === null) return;
    const start = threadStart.get(selectedThread);
    if (start === undefined) return;
    // The thread ends where the next one starts (minus the blank line between them),
    // or at the panel's bottom border.
    const later = [...threadStart.values()].filter((n) => n > start);
    const end = later.length > 0 ? Math.min(...later) - 1 : lines.length - 1;
    setTop((t) => {
      if (start < t) return start;
      if (end > t + bodyHeight) return Math.min(start, end - bodyHeight);
      return t;
    });
    // Only when the cursor moves (or the panel opens): not on every scroll.
  }, [selectedThread, commentsOpen]);

  const handleKey = (input: string, key: Key) => {
    if (key.escape || input === "q" || key.leftArrow || input === "h" || key.backspace) onClose();
    else if (key.downArrow || input === "j") scrollBy(1);
    else if (key.upArrow || input === "k") scrollBy(-1);
    else if (key.pageDown || input === " ") scrollBy(page);
    else if (key.pageUp || input === "b") scrollBy(-page);
    else if (input === "g" || key.home) scrollTo(0);
    else if (input === "G" || key.end) scrollTo(maxTop);
    else if (input === "o") openInBrowser(issue.url);
    // s / P / e change status / priority / estimate. Opens the edit screen only.
    else if (input === "s") onEdit("status");
    else if (input === "P") onEdit("priority");
    else if (input === "e") onEdit("estimate");
    else if (input === "?") onHelp();
    // Folding. c and enter are NOT in expandBurst's repeatable keys, so a held key or a
    // paste ("cc") is dropped there and can't toggle twice.
    else if (key.tab) moveThread(key.shift ? -1 : 1);
    else if (key.return) toggleThread();
    else if (input === "c") {
      revealRef.current = true; // reopening brings you back to the picked thread
      setCommentsOpen((open) => !open);
    }
  };
  // A chunk like "jjj" counts as three presses (see keys.ts).
  // isActive: switched OFF while the edit panel floats over this screen, so one keypress
  // never drives two things at once.
  // Wheel scrolls the body (only while this screen has the input: not under a panel).
  // A left click on the body: map the screen row to a body line (the body starts right
  // under the pinned header), then do what that line offers (see clickTarget).
  const clickBody = (y: number) => {
    const row = y - headerHeight;
    if (row < 0 || row >= bodyHeight) return; // the header or the footer
    const target = clickTarget(lines[shownTop + row]);
    // A tab at the last thread changes nothing, so its reveal request may still be
    // pending; a click must not trigger it.
    revealRef.current = false;
    if (target?.kind === "comments") setCommentsOpen((open) => !open);
    else if (target?.kind === "thread") {
      setSelectedThread(target.id);
      if (target.fold) toggleThread(target.id);
    }
  };
  useMouse((event) => {
    if (event.kind === "wheel") scrollBy(event.direction === "up" ? -WHEEL_LINES : WHEEL_LINES);
    else if (event.kind === "press" && event.button === "left") clickBody(event.y);
  }, inputActive);

  useInput(
    (input, key) => {
      for (const char of expandBurst(input)) handleKey(char, key);
    },
    { isActive: inputActive },
  );

  // --- Header pieces ----------------------------------------------------------
  const muted = isFinished(issue.state.type);
  const estimate = formatEstimate(issue);
  const due = formatDue(issue);
  const { shown, hidden } = fitLabels(issue.labels.nodes, innerWidth);
  const detail = load.status === "ready" ? load.detail : null;
  const people = detail
    ? [detail.assignee ? `assigned to ${detail.assignee}` : "unassigned", detail.project].filter(Boolean).join("  ·  ")
    : load.status === "loading"
      ? "loading…"
      : "";

  const visible = lines.slice(shownTop, shownTop + bodyHeight);
  const hasAbove = shownTop > 0;
  const hasBelow = shownTop + bodyHeight < lines.length;

  return (
    <Box flexDirection="column" width={columns} height={rows} paddingX={1}>
      {/* ---- Pinned header: always exactly headerHeight lines ---- */}
      <Box flexDirection="column" flexShrink={0}>
        <Text wrap="truncate-end">
          <Text bold>{issue.identifier}</Text>
          <Text>{"  "}</Text>
          <Text color={issue.state.color}>{"●"}</Text>
          <Text>{` ${issue.state.name}`}</Text>
        </Text>
        {titleLines.map((line, index) => (
          <Text key={index} bold>
            {line}
          </Text>
        ))}
        <Text wrap="truncate-end">
          <PriorityGlyph priority={issue.priority} muted={muted} />
          <Text>{`  ${PRIORITY_NAMES[issue.priority] ?? ""}`}</Text>
          {estimate ? <Text dimColor>{"  ·  "}</Text> : null}
          {estimate ? <Text>{estimate}</Text> : null}
          {due ? <Text dimColor>{"  ·  "}</Text> : null}
          {due ? (
            <Text color={due.overdue ? "#eb5757" : undefined} dimColor={!due.overdue}>
              {due.text}
            </Text>
          ) : null}
        </Text>
        <Text dimColor wrap="truncate-end">
          {people === "" ? " " : people}
        </Text>
        <Text wrap="truncate-end">
          {shown.length === 0 ? " " : null}
          {shown.map((label, index) => (
            <Text key={label.name}>
              {index > 0 ? "  " : ""}
              <Text color={label.color}>{"●"}</Text>
              <Text dimColor>{` ${label.name}`}</Text>
            </Text>
          ))}
          {hidden > 0 ? <Text dimColor>{`  +${hidden}`}</Text> : null}
        </Text>
        <Text> </Text>
      </Box>

      {/* ---- Scrolling body ---- */}
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {load.status === "loading" ? <Text dimColor>Loading description and comments…</Text> : null}
        {load.status === "error" ? <Text color="red">{load.message}</Text> : null}
        {visible.map((line, index) => (
          <Box key={shownTop + index} flexShrink={0}>
            <Text wrap="truncate-end">
              {lineSegments(line, innerWidth).map((segment, i) => (
                <SegmentText key={i} segment={segment} />
              ))}
            </Text>
          </Box>
        ))}
      </Box>

      {/* ---- Footer ---- */}
      <Box flexDirection="column" flexShrink={0}>
        <Text dimColor wrap="truncate-end">
          {"? help  ↑↓ scroll  esc back  space page"}
        </Text>
        <Text wrap="truncate-end">
          {notice ? <Text color="green">{`✓ ${notice}  `}</Text> : null}
          <Text dimColor>
            {lines.length > 0
              ? `${hasAbove ? "▲ " : ""}${hasBelow ? "▼ " : ""}lines ${shownTop + 1}–${Math.min(lines.length, shownTop + bodyHeight)} of ${lines.length}`
              : " "}
          </Text>
        </Text>
      </Box>
    </Box>
  );
}
