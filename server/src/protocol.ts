// Wire protocol and record shapes shared by the server and the web client.
// Everything travels as JSON over a single WebSocket, so a relay can carry it later.

export type TabType = 'shell' | 'claude' | 'files' | 'browser' | 'changes';

/** A file git reports as changed. */
export interface GitFile {
  path: string;
  /** M modified, A added, D deleted, R renamed, ? new (untracked), U conflict */
  status: string;
  /** For a rename, the old path. */
  from?: string;
}

/** What a Browser tab's page is showing. */
export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
}

/** How a file is previewed in a Files tab. */
export type FileKind = 'image' | 'video' | 'audio' | 'markdown' | 'html' | 'text' | 'binary';

export interface FileInfo {
  path: string;
  name: string;
  size: number;
  mtime: number;
  kind: FileKind;
  /** Where the file's bytes can be fetched from this server. */
  url: string;
}

export interface FsEntry {
  name: string;
  /** Absolute path on the server. */
  path: string;
  dir: boolean;
  size: number;
  mtime: number;
}

/** A git worktree of a project's repository: another checkout of it, on its own branch. */
export interface Worktree {
  /** Absolute path on the server. */
  path: string;
  /** Short branch name; unset when no branch is checked out. */
  branch?: string;
  /** Short commit id. */
  head?: string;
  /** The checkout the repository was made in; it cannot be removed. */
  main: boolean;
  locked?: boolean;
  /** Its folder is gone; git only still remembers it. */
  missing?: boolean;
}

/** Work a Claude session runs beside its main thread: a subagent, a background command, a monitor. */
export interface ClaudeTask {
  id: string;
  /** 'agent', 'shell', or what Claude Code calls any other kind. */
  kind: string;
  /** Subagents: the agent type, such as "Explore". */
  agent?: string;
  description: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  /** True when Claude is not waiting for it; false while the call that started it blocks the turn. */
  background: boolean;
  /** The tool call that started it; its work is shown under that call. */
  tool?: string;
  /** The subagent that started it, if one did. */
  parent?: string;
  started: number;
  ended?: number;
  /** The latest one-line status, or how it ended. */
  summary?: string;
  /** The tool it used last. */
  lastTool?: string;
  tokens?: number;
  toolUses?: number;
  /** Subagents: what it was asked to do. */
  prompt?: string;
  /** A running subagent the user paused. It goes on until it is about to use a tool, and waits there. */
  paused?: boolean;
  /** With `paused`: it has reached that point and is waiting to be resumed. */
  held?: boolean;
}

/** How full a Claude session's context window is. */
export interface ClaudeContext {
  tokens: number;
  /** The size of the window, in tokens. */
  max: number;
  /** Percent of the window in use, 0 to 100. */
  pct: number;
}

/** One of the plan's usage limits. */
export interface QuotaWindow {
  /** Percent of the allowance used, 0 to 100. */
  used: number;
  /** When the allowance is full again, in ms since 1970. */
  resets?: number;
}

/** What is used of the Claude plan's allowances. They belong to the account, not to one tab. */
export interface ClaudeQuota {
  /** The limit that renews every five hours. */
  session?: QuotaWindow;
  /** The weekly limit. */
  week?: QuotaWindow;
  /** Such as "pro" or "max". */
  plan?: string;
  /** When this was read. */
  at: number;
}

/** Permission modes a Claude tab can be put in. */
export type ClaudeMode = 'default' | 'acceptEdits' | 'plan' | 'auto';

/** A model a Claude tab can be switched to. */
export interface ModelChoice {
  value: string;
  name: string;
  description?: string;
}

/** A slash command a Claude tab can run, as in `/compact`. */
export interface SlashCmd {
  name: string;
  description: string;
  /** What to type after the name, such as "<file>". */
  hint?: string;
}

export interface ProjectMeta {
  id: string;
  name: string;
  /** Directory new tabs of this project start in. */
  root: string;
  tabOrder: string[];
  created: number;
}

export interface TabMeta {
  id: string;
  proj: string;
  type: TabType;
  title: string;
  /** Last known working directory; restored when the shell is respawned. Files tabs: the folder shown. */
  cwd: string;
  /** Files tabs: the file being previewed. */
  file?: string;
  /** Browser tabs: the address last shown, reopened after a restart. */
  url?: string;
  nextSeq: number;
  created: number;
  /** Claude tabs: the agent session to resume, once one exists. */
  sessionId?: string;
  /** Claude tabs: permission mode. */
  mode?: ClaudeMode;
  /** Claude tabs: model reported by the last session start. */
  model?: string;
  /** Claude tabs: the model the user picked; unset means Claude Code's default. */
  wantModel?: string;
  /** Claude tabs: the worktree Claude moved its work into, while it is in one. */
  tree?: string;
}

export interface CommandRec {
  seq: number;
  text: string;
  cwd: string;
  start: number;
  end?: number;
  /** null when the command did not finish normally (server stopped, shell died). */
  exit?: number | null;
  interrupted?: boolean;
  /** Bytes of output stored; storage stops at the per-command cap. */
  outBytes?: number;
  truncated?: boolean;
}

export interface CommandWithOutput extends CommandRec {
  output: string;
  /** True while the command is showing a full-screen program (an editor, a pager). */
  screen?: boolean;
  /** True when only the tail of the stored output was sent. */
  outputClipped?: boolean;
}

/** An image attached to a message, as sent by the client. */
export interface ImageData {
  /** image/png, image/jpeg, image/gif or image/webp */
  mime: string;
  /** base64 */
  data: string;
}

/** A message waiting for Claude to finish the current turn. */
export interface QueuedMsg {
  id: number;
  text: string;
  /** Number of attached images. */
  images: number;
}

/** One stored entry of a Claude tab's conversation. */
export type ClaudeEventBody =
  | {
      k: 'user';
      text: string;
      /** Attached images; their data is fetched separately with claudeImage. */
      images?: { mime: string; bytes: number }[];
    }
  | { k: 'text'; text: string; parent?: string }
  | { k: 'thinking'; text: string; parent?: string }
  | {
      k: 'tool';
      id: string;
      name: string;
      input: unknown;
      /** Set when the tool belongs to a subagent: the id of the tool call that started it. */
      parent?: string;
      result?: string;
      isError?: boolean;
      /** Approval state, when this call needed the user's approval. */
      perm?: 'pending' | 'allow' | 'always' | 'deny' | 'expired';
      permTitle?: string;
      permAlways?: boolean;
      /** AskUserQuestion: the user's answer to each question, keyed by question text. */
      answers?: Record<string, string>;
    }
  | {
      k: 'result';
      ok: boolean;
      subtype: string;
      ms: number;
      cost: number;
      turns: number;
      errors?: string[];
    }
  /** Something that happened to the conversation itself, such as being compacted or cleared. */
  | { k: 'note'; text: string }
  | { k: 'error'; text: string };

export type ClaudeEvent = ClaudeEventBody & { seq: number; ts: number };

export interface ProjectView extends ProjectMeta {
  /** `bg`: Claude tabs, the number of background tasks still running. */
  tabs: (TabMeta & { busy: boolean; bg?: number })[];
}

export interface ServerInfo {
  platform: string;
  home: string;
  shell: string;
  version: string;
  /** Whether a password is set, for the password dialog. */
  hasPassword: boolean;
}

/** A network other computers could reach lightshell on: one this computer is on now, or one it remembers. */
export interface NetworkView {
  id: string;
  name: string;
  /** `new`: nobody has decided yet, so it is not served. */
  state: 'allowed' | 'blocked' | 'new';
  /** Whether this computer is on it right now. */
  here: boolean;
  subnet?: string;
  /** This computer's address there. */
  address?: string;
  /** Its name there, such as `laptop.local`, when other computers can look it up. */
  host?: string;
  /** Whether other computers can connect there at this moment. */
  serving: boolean;
  /** Why it is allowed but not served. */
  error?: string;
}

export type ClientMsg =
  /** The stored access token, or what the user typed in the sign-in box (password or token). */
  | { type: 'auth'; token?: string; password?: string }
  | { type: 'createProject'; name: string; root?: string }
  | { type: 'renameProject'; proj: string; name: string }
  | { type: 'deleteProject'; proj: string }
  /** `cwd`: the folder the tab starts in, such as a worktree; the project's folder when left out. */
  | { type: 'createTab'; proj: string; title?: string; kind?: TabType; cwd?: string }
  /** Puts the project's tabs in this order; tabs left out keep their place after the listed ones. */
  | { type: 'orderTabs'; proj: string; order: string[] }
  /** Asks for the worktrees of the project's repository. */
  | { type: 'worktrees'; proj: string }
  /** Makes a worktree on branch `name`, which is created from the current commit when it does not exist. */
  | { type: 'worktreeAdd'; proj: string; name: string }
  /** `force` also removes one with uncommitted changes. */
  | { type: 'worktreeRemove'; proj: string; path: string; force?: boolean }
  /** Stops one subagent or background command of a Claude tab. */
  | { type: 'claudeTaskStop'; proj: string; tab: string; id: string }
  /** Lets the turn go on while a subagent or command Claude is waiting for keeps running. */
  | { type: 'claudeTaskBackground'; proj: string; tab: string; id: string }
  /** Holds a running subagent before the next tool it uses, until claudeTaskResume. */
  | { type: 'claudeTaskPause'; proj: string; tab: string; id: string }
  | { type: 'claudeTaskResume'; proj: string; tab: string; id: string }
  /** Takes a subagent or background command off the list; one that still runs is stopped first. */
  | { type: 'claudeTaskRemove'; proj: string; tab: string; id: string }
  | { type: 'renameTab'; proj: string; tab: string; title: string }
  | { type: 'closeTab'; proj: string; tab: string }
  | { type: 'openTab'; proj: string; tab: string; before?: number; limit?: number }
  | { type: 'run'; proj: string; tab: string; text: string }
  | { type: 'input'; proj: string; tab: string; data: string }
  /** Asks what the word before `pos` on a shell tab's command line could be completed to. */
  | { type: 'complete'; proj: string; tab: string; id: number; text: string; pos: number }
  | { type: 'interrupt'; proj: string; tab: string }
  | { type: 'resize'; proj: string; tab: string; cols: number; rows: number }
  /** Sent while Claude is working, the message is queued and delivered when the turn ends. */
  | { type: 'claudeSend'; proj: string; tab: string; text: string; images?: ImageData[] }
  | { type: 'claudeUnqueue'; proj: string; tab: string; id: number }
  /** Answers to an AskUserQuestion call, keyed by question text. */
  | { type: 'claudeAnswer'; proj: string; tab: string; id: string; answers: Record<string, string> }
  /** Asks for the data of image n of the user message with this seq. */
  | { type: 'claudeImage'; proj: string; tab: string; seq: number; n: number }
  | { type: 'claudeInterrupt'; proj: string; tab: string }
  | { type: 'claudePermission'; proj: string; tab: string; id: string; decision: 'allow' | 'always' | 'deny' }
  | { type: 'claudeMode'; proj: string; tab: string; mode: ClaudeMode }
  /** Lists a folder in a Files tab and makes it the tab's folder; without a path, the tab's current one. */
  | { type: 'fsList'; proj: string; tab: string; path?: string }
  /** Describes a file for preview and remembers it on the tab; null closes the preview. */
  | { type: 'fsOpen'; proj: string; tab: string; path: string | null }
  /** Starts showing a Browser tab's page to this client, at this size in CSS pixels. */
  | { type: 'browserOpen'; proj: string; tab: string; width: number; height: number; scale?: number }
  /** Stops the stream to this client; the page stays open on the server. */
  | { type: 'browserLeave'; proj: string; tab: string }
  | { type: 'browserNav'; proj: string; tab: string; url?: string; action?: 'back' | 'forward' | 'reload' | 'stop' }
  | { type: 'browserResize'; proj: string; tab: string; width: number; height: number; scale?: number }
  | {
      type: 'browserMouse';
      proj: string;
      tab: string;
      kind: 'move' | 'down' | 'up' | 'wheel';
      x: number;
      y: number;
      button?: 'left' | 'middle' | 'right';
      buttons?: number;
      clicks?: number;
      dx?: number;
      dy?: number;
      mods?: number;
    }
  /** `mods`: Alt 1, Ctrl 2, Meta 4, Shift 8. */
  | { type: 'browserKey'; proj: string; tab: string; kind: 'down' | 'up'; key: string; code: string; mods?: number }
  /** Text to insert where the page's cursor is, as from a paste. */
  | { type: 'browserText'; proj: string; tab: string; text: string }
  /**
   * Shows a path that appeared in a shell or Claude tab in the project's Files tab (made if there is
   * none). A relative path is tried against `base`, then the folder of tab `from`, then the project root,
   * then the folders named in `command` (so the names `ls some/dir` prints can be opened).
   */
  | { type: 'fsReveal'; proj: string; path: string; base?: string; from?: string; command?: string }
  /** Saves a text file. With `mtime`, only if the file still has that modification time. */
  | { type: 'fsWrite'; proj: string; tab: string; path: string; text: string; mtime?: number }
  /** `model: null` goes back to Claude Code's default. */
  | { type: 'claudeModel'; proj: string; tab: string; model: string | null }
  /** Files tabs: `path` is the folder for mkdir and create, the item for rename and delete; `name` the new name. */
  | { type: 'fsOp'; proj: string; tab: string; op: 'mkdir' | 'create' | 'rename' | 'delete'; path: string; name?: string }
  | { type: 'gitStatus'; proj: string; tab: string }
  | { type: 'gitDiff'; proj: string; tab: string; path: string }
  /** Lists the folders inside a folder, for picking a project directory. No path means the home folder. */
  | { type: 'dirList'; id: number; path?: string }
  /** Sets or changes the password, or removes it with `password: null`. `current` is needed when one is set. */
  | { type: 'setPassword'; current?: string; password: string | null }
  /** Allows or blocks other computers on a network, or with null forgets it. Only from the server's own computer. */
  | { type: 'lanSet'; id: string; allow: boolean | null };

export type ServerMsg =
  /** `token` is sent after a password sign-in, for the browser to keep. */
  | { type: 'authOk'; info: ServerInfo; token?: string }
  | { type: 'authFailed'; message?: string }
  /** Answer to dirList: the folders in `path`. On Windows '' lists the drives. */
  | { type: 'dirListed'; id: number; path: string; parent: string | null; folders: { name: string; path: string }[]; truncated: boolean; error?: string }
  /** Answer to setPassword. On success `token` is the new access token, for this browser to keep. */
  | { type: 'passwordSet'; ok: boolean; error?: string; token?: string; hasPassword: boolean }
  /** The networks and what is decided about each; sent only to browsers on the server's own computer. */
  | { type: 'lan'; networks: NetworkView[]; port: number }
  | { type: 'projects'; projects: ProjectView[] }
  | {
      type: 'history';
      proj: string;
      tab: string;
      commands: CommandWithOutput[];
      /** True when older commands exist before the first one returned. */
      more: boolean;
      /** Set when this answers a request for an older page. */
      before?: number;
    }
  | { type: 'cmdStart'; proj: string; tab: string; cmd: CommandRec }
  | { type: 'output'; proj: string; tab: string; seq: number; data: string }
  | { type: 'cmdEnd'; proj: string; tab: string; cmd: CommandRec }
  | { type: 'gitStatus'; proj: string; tab: string; root?: string; branch?: string; ahead?: number; behind?: number; files: GitFile[]; error?: string }
  | { type: 'gitDiff'; proj: string; tab: string; path: string; diff: string; clipped: boolean; error?: string }
  | { type: 'completed'; proj: string; tab: string; id: number; from: number; to: number; items: { insert: string; label: string; dir?: boolean }[] }
  /** A full-screen program took over (`open`), drew something (`data`), or gave the screen back (`close`). Not stored. */
  | { type: 'term'; proj: string; tab: string; seq: number; open?: boolean; data?: string; close?: boolean }
  | { type: 'tabCwd'; proj: string; tab: string; cwd: string }
  | {
      type: 'claudeHistory';
      proj: string;
      tab: string;
      events: ClaudeEvent[];
      more: boolean;
      before?: number;
      /** Text of the reply being written right now, not yet stored as an event. */
      live: string;
      queued: QueuedMsg[];
      /** Slash commands for the command menu; empty until a session has reported them. */
      commands: SlashCmd[];
      /** Models for the model menu; empty until a session has reported them. */
      models: ModelChoice[];
      /** Subagents and background commands of the running session. */
      tasks: ClaudeTask[];
      /** Unknown until the session has answered once. */
      context?: ClaudeContext;
      /** Absent when the account has no plan limits (an API key), or before they were first read. */
      quota?: ClaudeQuota;
    }
  | { type: 'claudeContext'; proj: string; tab: string; context: ClaudeContext }
  | { type: 'claudeQuota'; quota: ClaudeQuota | null }
  | { type: 'claudeTasks'; proj: string; tab: string; tasks: ClaudeTask[] }
  /** The project's worktrees: the answer to worktrees, and sent to everyone when they change. `op` is set on the answer to an add or remove. */
  | { type: 'worktrees'; proj: string; list: Worktree[]; error?: string; op?: { ok: boolean; added?: string; error?: string; dirty?: boolean } }
  | { type: 'claudeModels'; proj: string; tab: string; models: ModelChoice[] }
  | { type: 'claudeCommands'; proj: string; tab: string; commands: SlashCmd[] }
  | { type: 'claudeQueue'; proj: string; tab: string; queued: QueuedMsg[] }
  | { type: 'claudeImage'; proj: string; tab: string; seq: number; n: number; image: ImageData | null }
  /** A new event, or a changed one (same seq) such as a tool call that got its result. */
  | { type: 'claudeEvent'; proj: string; tab: string; event: ClaudeEvent }
  | { type: 'claudeDelta'; proj: string; tab: string; text: string }
  | {
      type: 'fsList';
      proj: string;
      tab: string;
      path: string;
      /** Folder above this one; null at the top. On Windows '' lists the drives. */
      parent: string | null;
      entries: FsEntry[];
      /** True when the folder has more entries than were sent. */
      truncated: boolean;
      error?: string;
    }
  | {
      type: 'fsFile';
      proj: string;
      tab: string;
      /** null when the preview was closed. */
      file: FileInfo | null;
      error?: string;
    }
  | { type: 'browserState'; proj: string; tab: string; state: BrowserState | null; error?: string }
  /** A JPEG of the page, base64; sent only to clients showing the tab. */
  | { type: 'browserFrame'; proj: string; tab: string; data: string; width: number; height: number }
  /** Answers fsReveal: the Files tab that now shows the path. */
  | { type: 'fsRevealed'; proj: string; tab: string }
  | {
      type: 'fsSaved';
      proj: string;
      tab: string;
      path: string;
      /** The file after saving; null when it was not saved. */
      file: FileInfo | null;
      /** True when the file changed on disk since it was opened, so nothing was written. */
      conflict?: boolean;
      error?: string;
    }
  | { type: 'error'; message: string };
