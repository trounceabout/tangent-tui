// src/detail.ts
// Everything for the detail panel that isn't drawing: fetching one issue's
// description + comments, and turning markdown-ish text into plain, word-wrapped
// lines. No terminal or styling code here, only plain strings and flags.
//
// SECURITY: descriptions and comments are written by other people, so every
// string is cleaned the moment it arrives (see cleanText / cleanMultiline).

import { cleanMultiline, cleanText, linearQuery } from "./linear.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type Comment = {
  author: string;
  createdAt: string;
  body: string;
};

// A conversation: the comment that started it, then every reply under it (oldest
// first). `id` is the root comment's id, used as the thread's key on screen (folds and
// the selection are tracked by it, not by position).
export type Thread = {
  id: string;
  root: Comment;
  replies: Comment[];
  // The root is itself a reply to a comment we didn't fetch (an older one), so the
  // start of this conversation is missing. Shown, never dropped.
  orphan: boolean;
};

export type IssueDetail = {
  description: string;
  assignee: string | null;
  project: string | null;
  createdAt: string;
  updatedAt: string;
  threads: Thread[];
  commentCount: number; // every comment fetched, roots and replies
  moreComments: boolean; // there are more than we fetched
};

// One line of the scrolling body, already wrapped to fit. Styling is just flags.
export type BodyLine = { text: string; bold?: boolean; dim?: boolean };

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------
const MAX_COMMENTS = 50;

const DETAIL_QUERY = `
  query IssueDetail($id: String!, $first: Int!) {
    issue(id: $id) {
      description
      createdAt
      updatedAt
      assignee { name displayName }
      project { name }
      comments(first: $first) {
        pageInfo { hasNextPage }
        nodes {
          id
          body
          createdAt
          user { name displayName }
          botActor { name }
          parent { id }
        }
      }
    }
  }
`;

// The shape of Linear's reply (everything optional-ish: bots have no user, etc.).
type DetailData = {
  issue: {
    description: string | null;
    createdAt: string;
    updatedAt: string;
    assignee: { name: string; displayName: string } | null;
    project: { name: string } | null;
    comments: {
      pageInfo: { hasNextPage: boolean };
      nodes: {
        id: string;
        body: string;
        createdAt: string;
        user: { name: string; displayName: string } | null;
        botActor: { name: string | null } | null;
        parent: { id: string } | null;
      }[];
    };
  } | null;
};

export async function fetchIssueDetail(apiKey: string, identifier: string): Promise<IssueDetail> {
  const data = await linearQuery<DetailData>(apiKey, DETAIL_QUERY, { id: identifier, first: MAX_COMMENTS });
  const issue = data.issue;
  if (!issue) throw new Error(`Issue ${cleanText(identifier)} was not found`);

  const raw = issue.comments.nodes;
  const threads = groupThreads(raw);

  return {
    description: cleanMultiline(issue.description ?? ""),
    assignee: issue.assignee ? cleanText(issue.assignee.displayName || issue.assignee.name) : null,
    project: issue.project ? cleanText(issue.project.name) : null,
    createdAt: cleanText(issue.createdAt),
    updatedAt: cleanText(issue.updatedAt),
    threads: threads.map(({ root, replies }) => ({
      id: cleanText(root.id),
      root: toComment(root),
      replies: replies.map(toComment),
      orphan: root.parent !== null,
    })),
    commentCount: raw.length,
    moreComments: issue.comments.pageInfo.hasNextPage,
  };
}

type RawComment = NonNullable<DetailData["issue"]>["comments"]["nodes"][number];

// Clean one comment from the API (SECURITY: every string is someone else's text).
const toComment = (c: RawComment): Comment => ({
  author: cleanText(c.user?.displayName || c.user?.name || c.botActor?.name || "Unknown"),
  createdAt: cleanText(c.createdAt),
  body: cleanMultiline(c.body),
});

// Linear returns comments newest-first and flat. Group them into conversations that
// read top to bottom: oldest thread first, each with its replies (also oldest first).
// ISO dates sort correctly as plain strings.
//
// A comment's thread is its TOPMOST ancestor among the comments we fetched. So a reply
// to a reply joins its thread, and a reply whose parent wasn't fetched starts its own
// (orphan) thread instead of vanishing.
function groupThreads(raw: RawComment[]): { root: RawComment; replies: RawComment[] }[] {
  const byId = new Map(raw.map((c) => [c.id, c]));
  const rootOf = (comment: RawComment): RawComment => {
    // `seen` stops a loop in bad data (A's parent is B, B's parent is A) from
    // spinning forever: we stop at the first comment we've already visited.
    const seen = new Set<string>();
    let current = comment;
    while (current.parent && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = byId.get(current.parent.id);
      if (!parent) break; // parent not fetched: this one is the top we have
      current = parent;
    }
    return current;
  };

  const byTime = (a: { createdAt: string }, b: { createdAt: string }) => a.createdAt.localeCompare(b.createdAt);
  const groups = new Map<string, { root: RawComment; replies: RawComment[] }>();
  for (const comment of [...raw].sort(byTime)) {
    const root = rootOf(comment);
    const group = groups.get(root.id) ?? { root, replies: [] };
    if (comment !== root) group.replies.push(comment);
    groups.set(root.id, group);
  }
  return [...groups.values()].sort((a, b) => byTime(a.root, b.root));
}

// ---------------------------------------------------------------------------
// Word wrapping
// ---------------------------------------------------------------------------

// Width in terminal columns. Bun.stringWidth knows that CJK characters and many
// emoji take 2 columns, which a plain `.length` would get wrong.
const cols = (text: string) => Bun.stringWidth(text);

// Wrap `text` to at most `width` columns. `firstPrefix` starts the first line and
// `restPrefix` starts the rest (so a bullet's text lines up under its first line).
// Words wider than a whole line are chopped. Whitespace is collapsed.
export function wrapText(text: string, width: number, firstPrefix = "", restPrefix = ""): string[] {
  const lines: string[] = [];
  let line = firstPrefix;
  let empty = true; // no words on the current line yet
  const flush = () => {
    lines.push(line);
    line = restPrefix;
    empty = true;
  };

  for (const word of text.split(/\s+/).filter((w) => w.length > 0)) {
    let rest = word;

    // A word too wide for even a fresh line: fill the line with as much as fits.
    while (cols(rest) > Math.max(1, width - cols(restPrefix))) {
      if (!empty) flush();
      let take = "";
      for (const ch of rest) {
        if (cols(line + take + ch) > width) break;
        take += ch;
      }
      if (take === "") take = [...rest][0] ?? ""; // always make progress
      line += take;
      rest = rest.slice(take.length);
      empty = false;
      flush();
    }
    if (rest === "") continue;

    if (!empty && cols(line) + 1 + cols(rest) > width) flush();
    line += (empty ? "" : " ") + rest;
    empty = false;
  }

  if (!empty || lines.length === 0) lines.push(line);
  return lines;
}

// Split text into pieces of at most `width` columns WITHOUT touching spaces
// (used for code, where indentation matters).
function chop(text: string, width: number): string[] {
  const pieces: string[] = [];
  let piece = "";
  for (const ch of text) {
    if (piece !== "" && cols(piece + ch) > width) {
      pieces.push(piece);
      piece = "";
    }
    piece += ch;
  }
  pieces.push(piece);
  return pieces;
}

// ---------------------------------------------------------------------------
// Markdown-lite
//
// Linear descriptions are markdown. We don't try to render all of it, just make
// it readable as plain text: headings bold, lists with bullets, task lists with
// boxes, quotes with a bar, code dimmed, images and links reduced to their text.
// ---------------------------------------------------------------------------

// Inline clean-up: images -> "[image: alt]", links -> just the text, **bold** -> bold.
//
// SECURITY: this text comes from other people. Every quantifier below is BOUNDED
// ({0,200}, not *). With an open-ended `[^\]]*`, an input of many unclosed "[" or
// "![" makes every start scan to the end of the text, which is quadratic: 100 KB
// of "![" took ~3.5 s and 1 MB would take minutes. Bounded, each start costs a
// fixed amount, so the total stays linear.
export const inline = (text: string) =>
  text
    .replace(/!\[([^\]]{0,200})\]\([^)]{0,2000}\)/g, (_match, alt: string) => (alt ? `[image: ${alt}]` : "[image]"))
    .replace(/\[([^\]]{1,200})\]\([^)]{0,2000}\)/g, "$1")
    .replace(/(\*\*|__)(.{0,500}?)\1/g, "$2");

// Hard limits on how much text we render, so one enormous description or comment
// can't freeze the screen. Past the limit we say so and point to the browser.
const MAX_DESCRIPTION_CHARS = 100_000;
const MAX_COMMENT_CHARS = 20_000;
const MAX_LINE_CHARS = 2_000;

export function renderMarkdown(markdown: string, width: number, maxChars = MAX_DESCRIPTION_CHARS): BodyLine[] {
  const out: BodyLine[] = [];
  let inCode = false;
  const truncated = markdown.length > maxChars;
  if (truncated) markdown = markdown.slice(0, maxChars);

  // At most one blank line in a row, and never one at the very start.
  const blank = () => {
    if (out.length > 0 && out[out.length - 1]?.text !== "") out.push({ text: "" });
  };
  const add = (lines: string[], style: Omit<BodyLine, "text"> = {}) => {
    for (const text of lines) out.push({ text, ...style });
  };

  for (const raw of markdown.split("\n")) {
    // trimEnd() is linear-time; a single line is also capped, so one giant line
    // can't dominate the work.
    const trimmed = raw.trimEnd();
    const line = trimmed.length > MAX_LINE_CHARS ? `${trimmed.slice(0, MAX_LINE_CHARS)}…` : trimmed;

    // ``` fences toggle "code mode".
    if (/^\s*(```|~~~)/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      add(chop(`  ${line}`, width), { dim: true });
      continue;
    }

    if (line.trim() === "") {
      blank();
      continue;
    }

    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    const numbered = /^(\s*)(\d+[.)])\s+(.*)$/.exec(line);
    const quote = /^\s*>\s?(.*)$/.exec(line);

    if (heading) {
      blank();
      add(wrapText(inline(heading[1] ?? ""), width), { bold: true });
    } else if (task) {
      const indent = " ".repeat(Math.min(6, (task[1] ?? "").length));
      const box = task[2] === " " ? "☐ " : "☑ ";
      add(wrapText(inline(task[3] ?? ""), width, indent + box, `${indent}  `));
    } else if (bullet) {
      const indent = " ".repeat(Math.min(6, (bullet[1] ?? "").length));
      add(wrapText(inline(bullet[2] ?? ""), width, `${indent}• `, `${indent}  `));
    } else if (numbered) {
      const indent = " ".repeat(Math.min(6, (numbered[1] ?? "").length));
      const marker = `${numbered[2] ?? ""} `;
      add(wrapText(inline(numbered[3] ?? ""), width, indent + marker, indent + " ".repeat(marker.length)));
    } else if (quote) {
      add(wrapText(inline(quote[1] ?? ""), width, "│ ", "│ "), { dim: true });
    } else {
      add(wrapText(inline(line), width));
    }
  }

  // Trim a trailing blank line.
  while (out[out.length - 1]?.text === "") out.pop();
  if (truncated) out.push({ text: "… text truncated (press o for the full text)", dim: true });
  return out;
}

// ---------------------------------------------------------------------------
// Relative time: "just now", "5m ago", "3h ago", "2d ago", "3w ago", else a date.
// ---------------------------------------------------------------------------
export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const seconds = Math.round((now.getTime() - then.getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  if (days < 35) return `${Math.floor(days / 7)}w ago`;
  return then.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// ---------------------------------------------------------------------------
// The whole scrolling body: two bordered panels, DESCRIPTION then COMMENTS.
//
// The borders are TEXT we produce here, not Ink's borderStyle, so every line of the
// body is one entry in the list below. The screen scrolls by counting entries, so it
// must know the exact height of everything; a border Ink drew would be invisible to
// that count.
// ---------------------------------------------------------------------------

// One line of the body. "row" is a line inside a panel: a thread gutter (tree lines,
// fold glyph), the text, and an optional dim note after it ("+2 replies").
// The tags say what a CLICK on the line does (see clickTarget): `panel` on a title,
// `thread` on every row of a thread, `foldsThread` on the thread's first comment.
export type DetailLine =
  | { kind: "top"; title: string; panel: "description" | "comments" }
  | { kind: "bottom" }
  | {
      kind: "row";
      gutter: string;
      line: BodyLine;
      note?: string;
      selected: boolean;
      thread?: string;
      foldsThread?: boolean;
    };

// What the reader has chosen on screen (not data): is the comments panel open, which
// threads are folded, which thread the cursor is on. Threads are named by id.
export type DetailViewState = {
  commentsOpen: boolean;
  foldedThreads: ReadonlySet<string>;
  selectedThread: string | null;
};

// "│▌" + gutter + text + " │": the frame takes 4 columns, so text gets width − 4.
const FRAME_COLUMNS = 4;

export const repliesNote = (count: number) => `+${count} ${count === 1 ? "reply" : "replies"}`;

export function buildDetailLines(
  detail: IssueDetail,
  width: number,
  view: DetailViewState,
): { lines: DetailLine[]; threadStart: Map<string, number> } {
  const lines: DetailLine[] = [];
  const threadStart = new Map<string, number>();
  const inner = Math.max(1, width - FRAME_COLUMNS);
  // `thread` (an id) marks the rows of a thread, so a click there can pick it.
  const row = (line: BodyLine, gutter = "", selected = false, extra: { note?: string; thread?: string; foldsThread?: boolean } = {}) =>
    lines.push({
      kind: "row",
      gutter,
      line,
      selected,
      ...(extra.note ? { note: extra.note } : {}),
      ...(extra.thread !== undefined ? { thread: extra.thread } : {}),
      ...(extra.foldsThread ? { foldsThread: true } : {}),
    });

  // ---- Description panel ----
  lines.push({ kind: "top", title: "DESCRIPTION", panel: "description" });
  const description = renderMarkdown(detail.description, inner);
  if (description.length === 0) row({ text: "No description.", dim: true });
  for (const line of description) row(line);
  lines.push({ kind: "bottom" });

  // ---- Comments panel ----
  const count = `${detail.commentCount}${detail.moreComments ? "+" : ""}`;
  lines.push({ kind: "top", title: `COMMENTS (${count}) ${view.commentsOpen ? "▾" : "▸"}`, panel: "comments" });
  if (!view.commentsOpen) {
    lines.push({ kind: "bottom" });
    return { lines, threadStart };
  }
  // We fetch the NEWEST comments, so if there are more, the missing ones are older.
  if (detail.moreComments) row({ text: "… older comments not shown (press o)", dim: true });
  if (detail.threads.length === 0) row({ text: "No comments.", dim: true });

  for (const [index, thread] of detail.threads.entries()) {
    if (index > 0 || detail.moreComments) row({ text: "" }); // a blank line between threads
    const selected = view.selectedThread === thread.id;
    const folded = view.foldedThreads.has(thread.id);
    const showReplies = !folded && thread.replies.length > 0;
    threadStart.set(thread.id, lines.length);

    const header = (comment: Comment) => {
      const when = relativeTime(comment.createdAt);
      return { text: `${comment.author}${when ? ` · ${when}` : ""}`, bold: true };
    };
    // Each body line gets `gutter`; replies are drawn a step further in.
    const body = (comment: Comment, gutter: string) => {
      for (const line of renderMarkdown(comment.body, Math.max(1, inner - cols(gutter)), MAX_COMMENT_CHARS)) {
        row(line, gutter, selected, { thread: thread.id });
      }
    };

    if (thread.orphan) row({ text: "↳ reply to an older comment", dim: true }, "", selected, { thread: thread.id });

    // The thread's first comment. Its glyph says what Enter would do: ▾ open (fold it),
    // ▸ folded (unfold it), ● nothing to fold (no replies).
    const glyph = thread.replies.length === 0 ? "● " : folded ? "▸ " : "▾ ";
    row(header(thread.root), glyph, selected, {
      thread: thread.id,
      foldsThread: true,
      ...(folded ? { note: repliesNote(thread.replies.length) } : {}),
    });
    // While replies follow, a vertical line runs down the left and joins them.
    body(thread.root, showReplies ? "│ " : "  ");

    if (!showReplies) continue;
    for (const [i, reply] of thread.replies.entries()) {
      const last = i === thread.replies.length - 1;
      row(header(reply), last ? "└─ " : "├─ ", selected, { thread: thread.id });
      body(reply, last ? "   " : "│  ");
    }
  }

  lines.push({ kind: "bottom" });
  return { lines, threadStart };
}

// What a click on this line does. The COMMENTS title folds the panel (like c). A
// thread's first comment picks the thread AND folds it (like tab to it, then enter).
// Any other line of a thread only picks it, so a click while reading never hides text.
// Folding is view state only: no click here ever changes anything in Linear.
export type ClickTarget =
  | { kind: "comments" }
  | { kind: "thread"; id: string; fold: boolean }
  | null;

export function clickTarget(line: DetailLine | undefined): ClickTarget {
  if (!line) return null;
  if (line.kind === "top") return line.panel === "comments" ? { kind: "comments" } : null;
  if (line.kind === "row" && line.thread !== undefined) return { kind: "thread", id: line.thread, fold: line.foldsThread === true };
  return null;
}

// Cut `text` to at most `width` columns, ending in "…" when it was cut.
function fit(text: string, width: number): string {
  if (width <= 0) return "";
  if (cols(text) <= width) return text;
  let out = "";
  for (const ch of text) {
    if (cols(out + ch) > width - 1) break;
    out += ch;
  }
  return `${out}…`;
}

// One piece of a drawn line, and how to style it. The screen maps roles to colors.
export type Segment = {
  text: string;
  role: "frame" | "title" | "mark" | "gutter" | "content" | "note";
  bold?: boolean;
  dim?: boolean;
};

// Spell one DetailLine out as pieces that together are EXACTLY `width` columns wide
// (so the right border lines up). Used by the screen to draw and by tests to check.
export function lineSegments(line: DetailLine, width: number): Segment[] {
  if (line.kind === "bottom") return [{ text: `╰${"─".repeat(Math.max(0, width - 2))}╯`, role: "frame" }];
  if (line.kind === "top") {
    const title = fit(line.title, Math.max(0, width - 6));
    const rest = Math.max(0, width - 5 - cols(title));
    return [
      { text: "╭─ ", role: "frame" },
      { text: title, role: "title" },
      { text: ` ${"─".repeat(rest)}╮`, role: "frame" },
    ];
  }

  const room = Math.max(0, width - FRAME_COLUMNS - cols(line.gutter));
  const text = fit(line.line.text, room);
  const note = line.note ? fit(`  ${line.note}`, room - cols(text)) : "";
  const pad = " ".repeat(Math.max(0, room - cols(text) - cols(note)));
  const segments: Segment[] = [
    { text: "│", role: "frame" },
    // The selected thread gets a bar in the accent color down its left side.
    { text: line.selected ? "▌" : " ", role: line.selected ? "mark" : "frame" },
    { text: line.gutter, role: "gutter" },
    { text, role: "content", ...(line.line.bold ? { bold: true } : {}), ...(line.line.dim ? { dim: true } : {}) },
  ];
  if (note) segments.push({ text: note, role: "note" });
  segments.push({ text: `${pad} │`, role: "frame" });
  return segments;
}

// The plain text of a line (tests, and anything that doesn't need colors).
export const lineText = (line: DetailLine, width: number) =>
  lineSegments(line, width)
    .map((s) => s.text)
    .join("");
