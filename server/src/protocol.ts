// Wire protocol and record shapes shared by the server and the web client.
// Everything travels as JSON over a single WebSocket, so a relay can carry it later.

export type TabType = 'shell' | 'claude' | 'files' | 'browser' | 'changes' | 'issues' | 'display' | 'work' | 'backend';

/** A file git reports as changed. */
export interface GitFile {
  path: string;
  /** M modified, A added, D deleted, R renamed, ? new (untracked), U conflict */
  status: string;
  /** For a rename, the old path. */
  from?: string;
}

/** What git says about one checkout: the answer to gitStatus. */
export interface RepoStatus {
  root?: string;
  /** Short branch name; empty when no branch is checked out. */
  branch?: string;
  /** Short commit id, when no branch is checked out. */
  head?: string;
  /** The branch this one pushes to and pulls from, such as `origin/main`. */
  upstream?: string;
  /** The upstream was deleted on the remote. */
  gone?: boolean;
  ahead?: number;
  behind?: number;
  /** The repository has no commit yet. */
  unborn?: boolean;
  /** The remote that is pushed to; unset when the repository has none. */
  remote?: string;
  remoteUrl?: string;
  /** `owner/name`, when the remote is on github.com. */
  github?: string;
  /** The branch work is merged into: the remote's default, else main or master. */
  defaultBranch?: string;
  /** A merge was started and is waiting for its conflicts to be settled. */
  merging?: boolean;
  /** How many sets of changes are put aside with Stash. */
  stashes?: number;
  /** When the remote was last asked for news by lightshell, in ms since 1970. */
  fetched?: number;
  /** Why the last such check failed. */
  fetchError?: string;
  files: GitFile[];
  error?: string;
  /** With `error`: the folder is not in a git repository at all. */
  noRepo?: boolean;
}

export interface GitBranch {
  name: string;
  /** Set when the branch exists only on this remote; switching to it makes a local one. */
  remote?: string;
  current?: boolean;
  upstream?: string;
  gone?: boolean;
  ahead?: number;
  behind?: number;
  /** When its last commit was made, in ms since 1970. */
  date?: number;
  subject?: string;
  /** The other checkout it is checked out in; it cannot be switched to here. */
  worktree?: string;
  /** All its commits are in the default branch, so deleting it loses nothing. */
  merged?: boolean;
}

/** One commit in a History list. */
export interface GitCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  /** In ms since 1970. */
  date: number;
  /** Branches and tags that point at it. */
  refs?: string[];
  /** Not on the remote yet. */
  unpushed?: boolean;
}

/** Something to do to a checkout. Each is one click in a Changes tab. */
export type GitAsk =
  | { op: 'init' }
  | { op: 'fetch' }
  /** `how` is needed only when both sides have new commits. */
  | { op: 'pull'; how?: 'merge' | 'rebase' }
  | { op: 'push' }
  /** Commits `paths` (as git status names them), or every change when left out. */
  | { op: 'commit'; message: string; paths?: string[]; push?: boolean }
  /** Checks a branch out; with `remote`, a new local branch following that remote's. */
  | { op: 'switch'; name: string; remote?: string }
  /** Makes a branch at the current commit and checks it out. */
  | { op: 'branch'; name: string }
  /** Merges the current branch into the default branch. */
  | { op: 'mergeToMain' }
  /** Merges the default branch into the current one, to settle conflicts here. */
  | { op: 'mergeFromMain' }
  | { op: 'mergeAbort' }
  /** Throws away the uncommitted changes to these files; a new file is deleted. */
  | { op: 'discard'; paths: string[] }
  /** Puts every uncommitted change aside, new files too, leaving the checkout clean. */
  | { op: 'stash' }
  /** Brings back what was put aside last. */
  | { op: 'stashPop' }
  /**
   * Ends the work in a worktree: removes it, closes the tabs opened in it, deletes its branch here and on the remote,
   * and pulls the default branch. Without `force`, only when the branch's commits are in the default branch.
   */
  | { op: 'finish'; force?: boolean }
  /** Deletes a branch. Without `force`, only one whose commits are all elsewhere. `remote` deletes it there too. */
  | { op: 'deleteBranch'; name: string; force?: boolean; remote?: boolean }
  /** Makes a repository on GitHub for this one and pushes to it. `name` may be `owner/name`. */
  | { op: 'publish'; name: string; private: boolean }
  /** Connects the repository to one that exists already. */
  | { op: 'remote'; url: string };

export interface GhAccount {
  /** Whether the `gh` program is on the server. */
  installed: boolean;
  /** The signed-in user; unset when gh is not signed in. */
  login?: string;
  /** The organizations the user belongs to, where a new repository can also go. */
  orgs?: string[];
}

export interface GhLabel {
  name: string;
  /** Six hex digits. */
  color?: string;
}

export interface GhIssue {
  number: number;
  title: string;
  open: boolean;
  author: string;
  labels: GhLabel[];
  assignees: string[];
  created: number;
  updated: number;
  url: string;
}

export interface GhComment {
  author: string;
  body: string;
  created: number;
}

export interface GhIssueDetail extends GhIssue {
  body: string;
  comments: GhComment[];
}

export interface GhPull {
  number: number;
  title: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  url: string;
  /** What the checks on its last commit say, when it has any. */
  checks?: 'passing' | 'failing' | 'pending';
  author?: string;
  /** approved, changes_requested or review_required, when the repository asks for reviews. */
  decision?: string;
  /** When someone other than its author last reviewed it. */
  reviewed?: number;
  /** The branch it asks to merge, and the one it would go into. */
  head?: string;
  base?: string;
  updated?: number;
  labels?: GhLabel[];
}

export interface GhReview {
  author: string;
  /** approved, changes_requested, commented, dismissed or pending */
  state: string;
  body: string;
  created: number;
}

/** A review comment on a line of the changes. */
export interface GhLineComment {
  author: string;
  body: string;
  path: string;
  line?: number;
  created: number;
  /** The lines of the diff it is about. */
  hunk?: string;
}

export interface GhPullDetail extends GhPull {
  body: string;
  created: number;
  comments: GhComment[];
  reviews: GhReview[];
  lineComments: GhLineComment[];
  /** Whether GitHub can merge it without conflicts. */
  mergeable?: 'yes' | 'no' | 'unknown';
  /** Each check on its last commit. `run` is the id of its GitHub Actions run, when it is one. */
  checkRuns?: { name: string; state: 'passing' | 'failing' | 'pending'; url?: string; run?: string }[];
  additions?: number;
  deletions?: number;
  files?: number;
}

/** A question for GitHub, asked through the server's `gh`. */
export type GhAsk =
  | { q: 'account' }
  | { q: 'issues'; open: boolean; search?: string }
  | { q: 'issue'; number: number }
  | { q: 'issueCreate'; title: string; body: string }
  | { q: 'issueComment'; number: number; body: string }
  | { q: 'issueState'; number: number; open: boolean }
  | { q: 'pulls'; open: boolean }
  | { q: 'pullView'; number: number }
  /** What the pull request changes, as a diff. */
  | { q: 'pullDiff'; number: number }
  | { q: 'pullComment'; number: number; body: string }
  /** What the failing checks printed. */
  | { q: 'pullLog'; number: number }
  | { q: 'pullMerge'; number: number; how: 'merge' | 'squash' | 'rebase' }
  /** Checks the pull request's branch out in the tab's checkout. */
  | { q: 'pullCheckout'; number: number }
  /** The pull request of the current branch. */
  | { q: 'pull' }
  /** Pushes the current branch and opens a pull request for it, titled from its commits. */
  | { q: 'pullCreate'; draft?: boolean }
  /** The latest runs of the repository's workflows, of one branch or one workflow when asked. */
  | { q: 'runs'; branch?: string; workflow?: number }
  /** One run with its jobs and their steps. */
  | { q: 'run'; id: number }
  /** What the failing steps of a run printed, or those of one of its jobs. */
  | { q: 'runLog'; id: number; job?: number }
  | { q: 'runRerun'; id: number; failed?: boolean }
  | { q: 'runCancel'; id: number }
  | { q: 'workflows' }
  /** The text of a workflow's file as it is on a branch. */
  | { q: 'workflowFile'; path: string; ref?: string }
  /** Starts a workflow that can be started by hand. */
  | { q: 'workflowRun'; workflow: number; ref: string; inputs?: Record<string, string> };

/** One run of a GitHub Actions workflow. */
export interface GhRun {
  id: number;
  /** What it ran for: the commit's or pull request's title. */
  title: string;
  workflow: string;
  workflowId: number;
  /** The workflow's file in the repository, like .github/workflows/ci.yml. */
  path?: string;
  /** The run's number within its workflow, and which try this is. */
  number: number;
  attempt: number;
  branch: string;
  sha: string;
  /** push, pull_request, workflow_dispatch, schedule... */
  event: string;
  status: 'queued' | 'running' | 'done';
  /** How a finished run ended: success, failure, cancelled, skipped, timed_out... */
  result?: string;
  /** Who it ran for. */
  actor?: string;
  /** Whether the account gh is signed in as started it, by a push or by hand. */
  mine?: boolean;
  created: number;
  started: number;
  updated: number;
  url: string;
}

export interface GhRunStep {
  number: number;
  name: string;
  status: GhRun['status'];
  result?: string;
  started?: number;
  ended?: number;
}

export interface GhRunJob {
  id: number;
  name: string;
  status: GhRun['status'];
  result?: string;
  started?: number;
  ended?: number;
  url?: string;
  steps: GhRunStep[];
}

export interface GhRunDetail extends GhRun {
  jobs: GhRunJob[];
}

export interface GhWorkflow {
  id: number;
  name: string;
  path: string;
  /** False when it is switched off on GitHub. */
  active: boolean;
}

/** A project's screen, where programs started with these variables open their windows. */
export interface DisplayState {
  /** As in DISPLAY: `:1`. */
  display: string;
  width: number;
  height: number;
  /** What a program needs in its environment to open its windows on this screen. */
  env: Record<string, string>;
  /** A file that sets them in a shell that sources it. */
  envFile: string;
  /** The window manager running on the screen, when there is one. */
  wm?: string;
}

/** What a person does on a screen. Positions are in the screen's pixels. `button`: 0 left, 1 middle, 2 right. */
export type DisplayInput =
  | { k: 'move'; x: number; y: number }
  | { k: 'down' | 'up'; x: number; y: number; button: number }
  | { k: 'wheel'; x: number; y: number; dx: number; dy: number }
  /** `key` and `code` as in a browser's keyboard event. */
  | { k: 'key'; down: boolean; key: string; code: string }
  /** Text to type, as from a paste. */
  | { k: 'text'; text: string }
  /** Lets go of every key and button held. */
  | { k: 'release' };

/** What a Browser tab's page is showing. */
export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  /** How many things went wrong on the page since it was loaded: failed requests and uncaught errors. */
  problems?: number;
  /** The test person whose browser this is; unset for the ordinary one. */
  person?: string;
}

/** Something that went wrong on the page of a Browser tab. */
export interface PageProblem {
  kind: 'request' | 'error';
  at: number;
  /** One line saying what happened. */
  text: string;
  method?: string;
  /** Without its query, which may hold secrets. */
  url?: string;
  status?: number;
  /** The start of what the server answered. */
  body?: string;
  /** XCiteDB: why it refused, and what it says would help. */
  reason?: string;
  fix?: string;
  /** The error the page ended in because of it. */
  then?: string;
  /** XCiteDB: the function that was called, and what it logged meanwhile. */
  fn?: string;
  logs?: string[];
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
  /** A file marked as a program that can be run. Never set on Windows, which has no such mark. */
  exec?: boolean;
  /** In a git repository: the file's status as in GitFile, or for a folder `M` when something inside changed. */
  git?: string;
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

/** An agent's tab in a checkout: it works there now, or did earlier. */
export interface CheckoutUser {
  tab: string;
  /** When it was last seen working there, in ms since 1970; unset when it was only opened there. */
  at?: number;
  /** This is the checkout it works in now. */
  now: boolean;
}

/** Work on a branch that is not in the default branch, counted in commits. */
export interface BranchWork {
  /** Commits the default branch does not have. */
  own?: number;
  /** Commits of the default branch it does not have. */
  lacks?: number;
  /** Everything on it is in the default branch. */
  merged?: boolean;
  /** Its last commit. */
  date?: number;
  subject?: string;
}

/** A checkout with what is in it, for seeing all the work in a repository at once. */
export interface CheckoutState extends Worktree, BranchWork {
  /** Files changed and not committed. */
  files: number;
  /** Commits to push and to pull. */
  ahead?: number;
  behind?: number;
  merging?: boolean;
  users: CheckoutUser[];
}

/** A branch that is not checked out anywhere. */
export interface LooseBranch extends BranchWork {
  name: string;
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

/** How much an agent may do without asking; each agent has its own list. */
export interface AgentMode {
  id: string;
  label: string;
  hint: string;
}

/**
 * A coding agent this server can run in an agent tab. Agent tabs have the type "claude" and their
 * messages are named claude…, for history's sake, whichever agent they run.
 */
export interface AgentInfo {
  id: string;
  /** As shown to people: "Claude". */
  name: string;
  glyph?: string;
  about?: string;
  /** Pictures can be attached to a message. */
  images: boolean;
  /** A message sent while it works is read at its next step, not only after the turn. */
  steers?: boolean;
  /** Its sessions say which models can be picked, and which slash commands they run. */
  models: boolean;
  commands: boolean;
  /** Empty when the agent has no modes to choose from. */
  modes: AgentMode[];
  /** Why it cannot be used on this server, when it cannot. */
  unavailable?: string;
}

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

/** A part of what /status shows. */
export interface StatusSection {
  title: string;
  rows: { label: string; value: string }[];
}

export interface ProjectMeta {
  id: string;
  name: string;
  /** Directory new tabs of this project start in. */
  root: string;
  tabOrder: string[];
  created: number;
  /** When it was put away. Its tabs and their history stay in the store, but nothing of it runs or is shown. */
  archived?: number;
}

/** An organization on XCiteDB that the signed-in user belongs to. */
export interface XciteOrg {
  id: string;
  name: string;
}

export interface XciteState {
  /** The XCiteDB server's address. */
  server: string;
  /** Who is signed in; left out when nobody is. */
  email?: string;
  orgs?: XciteOrg[];
  /** Whether the project asked about has XCiteDB keys. */
  connected?: boolean;
}

/** What connecting a project to XCiteDB made. */
export interface XciteMade {
  /** The project's id and name on XCiteDB. */
  id: string;
  name: string;
  /** The files in which the coding agent was told. */
  told: string[];
  /** Whether the npm client was installed. */
  client: boolean;
  /** The sandbox made for the project's folder; unset when that failed. */
  box?: string;
  /** What could not be done. */
  warning?: string;
}

/** Connecting a project to XCiteDB, which is up to the user. All but `state` and `connect` are about the account. */
export type XciteAsk =
  | { q: 'state' }
  | { q: 'signIn'; email: string; password: string }
  /** The code of the authenticator app, when the sign-in was answered with `need: 'code'`. */
  | { q: 'code'; code: string }
  | { q: 'signUp'; email: string; password: string; org: string }
  | { q: 'resend'; email: string }
  | { q: 'signOut' }
  /** Makes a project in `org`, or in an organization made for it, and sets the folder up. */
  | { q: 'connect'; name: string; org?: string; newOrg?: string };

/** A made-up user of the app, who exists only in a sandbox. */
export interface BackendPerson {
  name: string;
  email: string;
}

/** What a checkout works against on XCiteDB. */
export interface BackendState {
  /** The project has XCiteDB keys. */
  connected: boolean;
  server?: string;
  /** Its id on XCiteDB. */
  project?: string;
  /** The checkout's folder. */
  dir: string;
  /** The sandbox of this checkout; unset when it has none, so that the app here uses live data. */
  box?: { name: string; people: BackendPerson[]; /** It is the main checkout's: there was no room for another. */ shared?: boolean };
  /** lightshell has the key it needs to look at live data and to publish. */
  live: boolean;
  /** The project was connected by hand: its app uses the keys in its own files, with a sandbox or without. */
  own?: boolean;
  /** The project can be published: it looks like a web app, or was published before. */
  site?: boolean;
  /** Where it was published. */
  published?: { url: string; at: number };
}

export interface BackendFn {
  name: string;
  about?: string;
  version?: number;
  /** Of the latest runs that XCiteDB remembers. */
  runs: number;
  failed: number;
  last?: number;
}

export type BackendWhere = 'sandbox' | 'live';

/** What a project's control plane is made of: each is a file or a folder under xcitedb/control-plane. */
export type CpArea = 'function' | 'helper' | 'agent' | 'plugin' | 'binding' | 'policy' | 'trigger' | 'profile' | 'setting' | 'security' | 'index' | 'child' | 'key' | 'secret';

/** How an element on a server stands against the checkout's files. */
export interface CpStand {
  /**
   * same; new: only in the files; changed: the files differ; theirs: it was changed on the server
   * since it was deployed; gone: it was deployed and is no longer in the files; only: it is on the
   * server alone; blocked: XCiteDB would refuse it; unused: the file is there, and does nothing.
   */
  is: 'same' | 'new' | 'changed' | 'theirs' | 'gone' | 'only' | 'blocked' | 'unused';
  why?: string;
  fix?: string;
  /** Something to know that stops nothing. */
  note?: string;
  /** When it was last deployed. */
  at?: number;
}

export interface CpItem {
  /** The area and the name. */
  id: string;
  area: CpArea;
  name: string;
  /** Its main file, from the checkout's folder; unset when it is only on a server. */
  file?: string;
  /** What it does, in a sentence. */
  says?: string;
  /** Lets people who are not signed in change something. */
  risky?: boolean;
  /** Why its file cannot be read. */
  problem?: string;
  sandbox?: CpStand;
  live?: CpStand;
}

/** A server as a whole, against the files. */
export interface CpTarget {
  /** Why it could not be compared. */
  error?: string;
  /** Holds what was looked at: a deploy with it is refused when the files or the server changed since. */
  planHash?: string;
  /** The last deploy. */
  at?: number;
}

/** The control plane of a checkout: its files, and how the sandbox and live stand against them. */
export interface CpView {
  /** The folder it is in, from the checkout's folder; unset when there is none yet. */
  base?: string;
  items: CpItem[];
  sandbox?: CpTarget;
  live?: CpTarget;
  /** What kept it from being compared at all. */
  problem?: string;
  /** The project's own command for deploying, when it has one. */
  script?: string;
}

/** A file of an element. `hash` says what it was when read, so that nobody's change is written over. */
export interface CpFile {
  path: string;
  text: string;
  hash: string;
}

/** An element, to look at or to change. */
export interface CpPart {
  files: CpFile[];
  /** Where a file for it would be, when it has none. */
  at?: string;
  /** What each server has, for a setting without a file. */
  sandbox?: unknown;
  live?: unknown;
}

/** What differs between a server and the files. */
export interface CpDiff {
  files: { name: string; diff: string }[];
  /** What cannot be shown, and why. */
  note?: string;
  /** The server's version can be brought into the files. */
  take: boolean;
}

/** The name of a secret. No answer has a value. */
export interface CpSecret {
  id: string;
  label: string;
  used: string;
  /** The variable that a deploy takes its value from, and whether this checkout has it. */
  from?: string;
  have?: boolean;
  /** Whether it is set; unset when that is not known. */
  sandbox?: boolean;
  live?: boolean;
}

export interface BackendRun {
  at: number;
  ok: boolean;
  ms?: number;
  who?: string;
  /** Who it was, as XCiteDB knows them, when it was somebody signed in. */
  whoId?: string;
  /** What it was called with, when it was called from here: XCiteDB does not keep that. */
  input?: string;
  error?: string;
  logs: { at: number; level: string; text: string }[];
}

/** Something that went wrong in the backend. The same thing again and again is one. */
export interface BackendWrong {
  key: string;
  kind: 'run' | 'refused' | 'error';
  /** When it was last, and how many times it was. */
  at: number;
  count: number;
  /** The function that failed, or what was asked for. */
  what: string;
  fn?: string;
  text: string;
  /** XCiteDB's own word for the reason, and what it says would help. */
  reason?: string;
  fix?: string;
  who?: string;
  whoId?: string;
  /** Of what was refused: the data it was about, when that is known. */
  path?: string;
  action?: BackendAct;
  input?: string;
  logs: BackendRun['logs'];
}
export type BackendAct = 'read' | 'write' | 'delete' | 'list';

/** Why somebody may or may not do something. */
export interface BackendWhy {
  allowed: boolean;
  says: string;
  /** The element that decides, when it is one. */
  id?: string;
  name?: string;
  /** What that rule says. */
  rule?: string;
}

/** The versions of a function's code that a server keeps. */
export interface BackendVersion {
  n: number;
  active: boolean;
  /** It is what the files have. */
  mine: boolean;
  /** When this code was first deployed from here. */
  at?: number;
}

/** A call that is kept as a test. It is run in a session of its own, which has what the files say and nothing else. */
export interface BackendCall {
  /** The file it is in, and which it is there. */
  id: string;
  file: string;
  name: string;
  fn: string;
  /** Alice or Bob; unset for somebody who is not signed in. */
  as?: string;
  input: string;
  /** What should come of it, in words. */
  expects: string;
  /** The profile that answers for other services. */
  outside?: string;
  /** Why it cannot be read. */
  problem?: string;
}
export interface BackendCallResult {
  id: string;
  ok: boolean;
  why?: string;
  /** What it answered. */
  got: string;
  ms: number;
  logs: BackendRun['logs'];
}
export interface BackendCalls {
  calls: BackendCall[];
  /** The profiles in the files, and whether live has them as they are there: sessions take them from it. */
  profiles: { name: string; live: 'same' | 'other' | 'none' | 'unknown' }[];
  /** The hosts that functions may reach. */
  hosts: string[];
  /** Plugins, and how many of their answers are recorded. */
  recorded: { plugin: string; count: number }[];
}

/** Who can do what, found by asking XCiteDB as each of them. */
export interface BackendCheck {
  at: number;
  rows: { path: string; /** For people who are not signed in, and for one who is and does not own it. */ visitor: string; other: string }[];
  /** What should not be so. */
  bad: string[];
  /** What may be meant so, and is worth a look. */
  look: string[];
}

/** One thing of the backend that differs, in words. */
export interface BackendChange {
  kind: CpArea;
  name: string;
  how: 'new' | 'changed' | 'removed';
  says?: string;
  risky?: boolean;
  /** The file it is in, from the repository's root. */
  file?: string;
}

/** What publishing would do, for the user to look at first. */
export interface PublishLook {
  /** The host's name, and why it cannot be used yet, with the command that helps. */
  host: string;
  blocked?: { why: string; command?: string };
  account?: string;
  /** The name the project has, or will get, on the host. */
  name: string;
  linked: boolean;
  /** Files not committed, which are published as they are. */
  dirty: number;
  branch?: string;
  /** Commits since the last time. */
  commits?: number;
  backend?: { changes: BackendChange[]; planHash?: string; error?: string };
  check?: BackendCheck;
  test?: string;
  last?: PublishRecord;
  /** The record before the last can be put back. */
  undo?: boolean;
}

export interface PublishRecord {
  at: number;
  url: string;
  /** The address of this one deployment. */
  deployment: string;
  commit?: string;
  /** It was gone back to: the host keeps showing it until another is put in its place expressly. */
  held?: boolean;
}

/** A publishing under way, or how the last one ended. */
export interface PublishRun {
  since: number;
  state: 'going' | 'done' | 'failed';
  steps: { id: string; label: string; state: 'todo' | 'doing' | 'done' | 'failed' | 'skipped'; note?: string }[];
  /** The end of what the step under way printed. */
  tail: string;
  error?: string;
  url?: string;
}

/** About the backend of a project's checkout: `dir`, or the project's folder without one. */
export type BackendAsk =
  | { q: 'state' }
  /** Makes the checkout a sandbox and gives its app the sandbox's keys. */
  | { q: 'box' }
  /** The control plane, compared with the sandbox and with live; and the functions as they ran. */
  | { q: 'compare' }
  | { q: 'functions'; where: BackendWhere }
  | { q: 'part'; id: string }
  | { q: 'diff'; id: string; where: BackendWhere }
  /** Writes a file of the control plane. An empty `hash` makes a new one. */
  | { q: 'savePart'; path: string; text: string; hash: string }
  /** Brings what a server has into the files. */
  | { q: 'take'; id: string; where: BackendWhere }
  /** Brings the files to a server. Live needs the plan that was looked at. */
  | { q: 'deploy'; where: BackendWhere; planHash?: string; prune?: boolean; secrets?: boolean }
  | { q: 'secrets' }
  /** Sets a secret on a server, or clears it (null). It is written nowhere else. */
  | { q: 'setSecret'; where: BackendWhere; id: string; value: string | null }
  /** A key for live, for a project that has none in its files. It is kept in lightshell's own folder. */
  | { q: 'liveKey'; key: string; url: string }
  | { q: 'runs'; where: BackendWhere; name: string }
  /** Calls a function in the sandbox, as a test person when one is named. */
  | { q: 'try'; name: string; input: string; person?: string }
  /** Calls a function in a throwaway copy of live, as the person given: nothing it does is kept, or leaves the copy. */
  | { q: 'tryCopy'; name: string; input: string; person?: string; code: 'live' | 'files' }
  /** What failed and what was refused lately. */
  | { q: 'wrong'; where: BackendWhere }
  /** Which rule decides whether somebody may do something. `reason` is what XCiteDB said when it was refused. */
  | { q: 'why'; where: BackendWhere; person?: string; path: string; action: BackendAct; reason?: string }
  /** The versions of a function; what differs between one and what runs; and going back to one. */
  | { q: 'versions'; where: BackendWhere; name: string }
  | { q: 'versionDiff'; where: BackendWhere; name: string; n: number }
  | { q: 'goBack'; where: BackendWhere; name: string; n: number }
  /** The calls kept as tests, running them, keeping one, and dropping one. */
  | { q: 'calls' }
  | { q: 'runCalls'; ids?: string[]; record?: boolean }
  | { q: 'keepCall'; name: string; fn: string; person?: string; input: string; needs: string[]; outside?: string; expect: 'answer' | 'works' | 'fails' }
  | { q: 'dropCall'; id: string }
  | { q: 'forgetAnswers' }
  /** Brings one profile to live, where it does nothing until a session asks for it. */
  | { q: 'putProfile'; name: string }
  | { q: 'check' }
  /** What of the backend is among the changed files: those given, or the checkout's uncommitted ones. */
  | { q: 'changed'; files?: { path: string; status: string }[] }
  /** What went wrong on a Browser tab's page, and showing it as a test person (null: the ordinary browser). */
  | { q: 'problems'; tab: string }
  | { q: 'person'; tab: string; person: string | null }
  /** Fills in the page's sign-in form for the person it is shown as. */
  | { q: 'signIn'; tab: string }
  /** How the published app is doing. */
  | { q: 'health' }
  | { q: 'publishLook' }
  | { q: 'publish'; name: string; planHash?: string }
  | { q: 'publishRun' }
  | { q: 'publishUndo' };

/** Answers to BackendAsk: the part that the question is about. */
export interface BackendAnswer {
  type: 'backendAnswer';
  id: number;
  ok: boolean;
  error?: string;
  state?: BackendState;
  view?: CpView;
  functions?: BackendFn[];
  part?: CpPart;
  diff?: CpDiff;
  secrets?: CpSecret[];
  wrong?: BackendWrong[];
  why?: BackendWhy;
  versions?: BackendVersion[];
  calls?: BackendCalls;
  results?: BackendCallResult[];
  text?: string;
  runs?: BackendRun[];
  check?: BackendCheck;
  changes?: BackendChange[];
  problems?: PageProblem[];
  health?: { up: boolean; note: string; errors: { fn: string; text: string; at: number }[] };
  look?: PublishLook;
  run?: PublishRun | null;
  /** What was done, or what to know about it. */
  note?: string;
}

/** A project that was put away, as shown in the list of them. */
export interface ArchivedProject {
  id: string;
  name: string;
  root: string;
  archived: number;
  /** How many tabs it has. */
  tabs: number;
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
  /** Agent tabs: which agent; unset means Claude. */
  agent?: string;
  /** Agent tabs: one of the agent's modes. */
  mode?: string;
  /** Claude tabs: model reported by the last session start. */
  model?: string;
  /** Claude tabs: the model the user picked; unset means Claude Code's default. */
  wantModel?: string;
  /** Agent tabs: the worktree the agent works in, while that is another than the tab's folder. */
  tree?: string;
  /** Agent tabs: the checkouts it was seen working in and when last, the latest first. */
  places?: { path: string; at: number }[];
  /** Agent tabs: the plan this session works on, by its name; see WorkPlan. */
  plan?: string;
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
  /** Characters of output stored. */
  outBytes?: number;
  /** From before the oldest output was dropped instead: storage stopped at the cap and the end was lost. */
  truncated?: boolean;
  /** The output passed the cap for one command, and its oldest part was dropped to keep the latest. */
  trimmed?: boolean;
}

export interface CommandWithOutput extends CommandRec {
  output: string;
  /** True while the command is showing a full-screen program (an editor, a pager). */
  screen?: boolean;
  /** True when only the tail of the stored output was sent. */
  outputClipped?: boolean;
  /** How the command reads its keyboard right now, when it runs and that is not a line at a time with echo. */
  mode?: 'hidden' | 'keys';
}

/** An image attached to a message, as sent by the client. */
export interface ImageData {
  /** image/png, image/jpeg, image/gif or image/webp */
  mime: string;
  /** base64 */
  data: string;
}

/** A message sent while the agent works, which it has not read yet. */
export interface QueuedMsg {
  id: number;
  text: string;
  /** Number of attached images. */
  images: number;
  /** The agent has it and reads it at its next step; otherwise it waits for the turn to end. */
  handed?: boolean;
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
      /** What the turn changed in the checkout: two snapshots of it, and how many files differ. */
      changed?: { root: string; from: string; to: string; files: number };
    }
  /** Something that happened to the conversation itself, such as being compacted or cleared. */
  | { k: 'note'; text: string }
  /**
   * The agent has to be signed in to. `why`: its sign-in does not work (any more), it would have been
   * billed per use without the user having allowed that, or the user asked to sign in. `source`: what
   * it could be billed to per use instead. `state`: waiting for the user, signing in in the shell tab
   * `shell`, signed in, allowed to be billed per use, or no longer waited for.
   */
  | { k: 'signin'; why: 'expired' | 'api' | 'asked'; state: 'open' | 'running' | 'done' | 'api' | 'old'; source?: string; shell?: string; note?: string; held?: boolean }
  /** The answer to /status. */
  | { k: 'status'; sections: StatusSection[] }
  /** A question on the side (/btw), of which the agent keeps nothing; answered once `a` or `error` is set. */
  | { k: 'btw'; q: string; a?: string; error?: string }
  | { k: 'error'; text: string };

export type ClaudeEvent = ClaudeEventBody & { seq: number; ts: number };

export interface ProjectView extends ProjectMeta {
  /**
   * `bg`: Claude tabs, the number of background tasks still running. `asks`: agent tabs, what the
   * agent waits for the user to allow or answer, in a few words. `cut`: agent tabs, when a stop of
   * the server cut the agent's turn off, until it is taken up again or dismissed.
   */
  tabs: (TabMeta & { busy: boolean; bg?: number; asks?: string; cut?: number })[];
}

export interface ServerInfo {
  platform: string;
  home: string;
  shell: string;
  /** How that shell reads a command, which decides how the web app writes one. */
  shellKind: 'bash' | 'powershell';
  version: string;
  /** Whether a password is set, for the password dialog. */
  hasPassword: boolean;
  /** The agents an agent tab can run, the default first. */
  agents: AgentInfo[];
  /** Changes when the web client the server hands out does; a page from another build reloads itself. */
  build?: string;
}

/** Whether a newer lightshell is there to be had, and how bringing it in is going. */
export interface UpdateState {
  /** How this lightshell was installed, which decides where a newer one comes from. `none`: neither. */
  install: 'git' | 'npm' | 'none';
  version: string;
  /** What runs now and what is the newest: commits of a git checkout, versions from npm. */
  current?: string;
  latest?: string;
  /** How many commits (git) or versions (npm: 1) newer the newest is. */
  available: number;
  /** What is new, a line each. */
  notes?: string[];
  /** The sources in a checkout are newer than what was built from them, so a restart alone would change nothing. */
  stale?: boolean;
  /** Why it cannot be updated from here, when it cannot. */
  blocked?: string;
  /** Why the last look for a newer one failed. */
  error?: string;
  /** When it was last looked for. */
  checked?: number;
  /** Something else starts the server again when it stops (systemd), so a restart only stops it. */
  supervised?: boolean;
  /** An update or restart on its way: the step it is at and the end of what was printed. */
  running?: { step: string; n?: number; of?: number; log: string; restarting?: boolean };
  /** How the last update or restart ended. */
  last?: { ok: boolean; at: number; text: string; log?: string };
  /** An update or restart was asked for and waits for the agents to finish their turns. */
  waiting?: boolean;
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

/**
 * Where an item of the work queue stands. `doing` is set when it is given to someone, `review`
 * when work on it has stopped and left something to look at, `done` by a person or when git shows
 * the work in the default branch.
 */
export type WorkStatus = 'todo' | 'doing' | 'review' | 'done';

/** What git shows of the work on an item since it was started. */
export interface WorkEvidence {
  /** Commits made on the item's branch since it was started. */
  commits: number;
  /** Those commits are in the default branch. */
  merged: boolean;
  /** The branch is no longer there. */
  gone: boolean;
}

/**
 * One thing to do in a project. Each is a file in the project's folder, .lightshell/work/N-words.md,
 * which people and agents can read and edit as text and keep in git; this is that file, read.
 */
export type WorkPriority = 'high' | 'normal' | 'low';

/** What an item's work changed, for looking at it: two snapshots that the Changes tab can compare. */
export interface WorkReview {
  root: string;
  from: string;
  to: string;
  files: GitFile[];
  /** From where the item's work started; false when that is not known and only what is not committed is shown. */
  whole: boolean;
}

/** Which items of the queue are meant: every one that is to do, or only those with this tag, plan or priority. */
export interface WorkFilter {
  tag?: string;
  plan?: string;
  priority?: WorkPriority;
}

/** The queue being worked through by an agent tab, one item after the other, without anyone sending them. */
export interface WorkRun {
  tab: string;
  filter: WorkFilter;
  /** The agent is told to commit each item's work when it is finished. */
  commit: boolean;
  /** The item it is at, and those it went through. */
  item?: number;
  done: number[];
  /** `paused`: it waits for the user, `why` says for what. `ended`: over, kept to say how it went. */
  state: 'going' | 'paused' | 'ended';
  why?: string;
  /** It ends when the item under way is over. */
  last?: boolean;
  started: number;
  /** How many items that match are still to do. Not kept: counted when asked. */
  left?: number;
}

export interface WorkItem {
  id: number;
  title: string;
  status: WorkStatus;
  /** Topics it belongs to, lower case. */
  tags: string[];
  /** What is to be done, as Markdown. */
  body: string;
  /** What happened to it, oldest first: "2026-12-23 14:02 — given to Claude". */
  log: string[];
  created: number;
  updated: number;
  /** Its place in the queue: lower comes first, among items of the same priority. */
  rank: number;
  /** How pressing it is; left out for the ordinary. Items of a higher priority come first in the queue. */
  priority?: WorkPriority;
  /** The GitHub issue it is for. */
  issue?: number;
  /** A planning document it belongs to, as a path in the project. */
  plan?: string;
  /** The agent tab it was given to. */
  tab?: string;
  /** The branch the work is on, and the commit it started from. */
  branch?: string;
  base?: string;
  /** The file, as a path in the project's folder. */
  file: string;
  /** Where the work stands, as whoever does it last wrote it down. */
  progress?: WorkProgress;
  /** What was last sent to GitHub for it, for the mirror to tell which side changed. */
  mirrored?: string;
  evidence?: WorkEvidence;
  /** What the agent it was given to is seen doing, while its session is open. */
  activity?: WorkActivity;
  /** Since when the step it is on has been the one it is on, and since when it has had a problem written down. Of the running server. */
  stepSince?: number;
  troubleSince?: number;
  /** Its agent was asked where the work stands and has not answered yet. */
  asked?: boolean;
}

/** What an agent is seen doing in a turn, from the tool calls it reports. Not kept: it is of the running server. */
export interface WorkActivity {
  /** When the turn's first call was made, and its last. */
  since: number;
  at: number;
  /** How many calls so far. */
  tools: number;
  /** The last call, in a few words. */
  last?: string;
  /** The files it changed. */
  files: string[];
  /** What the user asked for that started the turn, and what came after it while it went on: a line each. */
  asked?: string;
  then?: string;
  /** What the agent last said in the conversation, cut short. */
  said?: string;
  /** Its last few calls, oldest first, each in a few words. */
  recent?: string[];
  /** When it last changed a file in this turn. */
  wroteAt?: number;
  /** A command it has run several times in this turn, and how many of those runs failed. */
  again?: { what: string; times: number; failed: number };
  /** Calls that failed. */
  failed: number;
  /** The turn is over: this is what it came to. */
  over?: boolean;
  /** It is being asked where the work stands. */
  reporting?: boolean;
}

/**
 * Where the work on an item stands, kept in the item's file under "## Progress" by whoever does
 * the work. It is what a look at the item shows, and what a new session carries on from.
 */
export interface WorkProgress {
  /** The steps, in order; the first that is not done is the one under way. */
  steps: { text: string; done: boolean }[];
  /** What unexpectedly stands in the way. */
  problems: string[];
  /** A few words on the state of things. */
  standing: string;
}

/**
 * One line of work in a project: a document (.lightshell/plans/NAME.md) saying what is wanted and
 * how, whose steps are the queue's items that name it. It outlives the sessions that work on it.
 */
export interface WorkPlan {
  /** Its file's name without the ending; what items and tabs name it by. */
  id: string;
  title: string;
  status: 'active' | 'paused' | 'done';
  /** The plan itself, as Markdown. */
  body: string;
  created: number;
  updated: number;
  /** The GitHub issue that follows it, when the project is mirrored. */
  issue?: number;
  mirrored?: string;
  file: string;
}

/** What a project has set for its work; kept in .lightshell/settings.json. */
export interface WorkSettings {
  /** The command that runs the project's tests. */
  test?: string;
  /** Items and plans are kept as GitHub issues too. */
  mirror: boolean;
  /** An agent that has worked on its item for a while without recording where it stands is asked. */
  report: boolean;
  /** How long that while is, in minutes of work. */
  reportAfter: number;
  /**
   * What an agent does with something broken it comes across that is not its item (a test that
   * fails for another reason, a bug it notices): `queue` adds it to the queue and carries on,
   * `fix` fixes it right away when that is small and adds it otherwise.
   */
  found: 'queue' | 'fix';
}

/** A document of the project that holds tasks or calls itself a plan. */
export interface WorkScanDoc {
  file: string;
  title: string;
  /** Its tasks that are not ticked, and those that are. */
  open: number;
  done: number;
  /** Open tasks that are not in the queue yet. */
  fresh: number;
  /** The plan it was brought in as, if it was. */
  plan?: string;
  /** The first few open tasks. */
  some: string[];
}

/** What a look through the project found that could be in the queue. */
export interface WorkScan {
  docs: WorkScanDoc[];
  /** The files with most TODO and FIXME comments, how many there are in all, and in how many files. */
  todoFiles: { file: string; count: number }[];
  todoTotal: number;
  todoIn: number;
}

/** The tests of one checkout: whether they run now, and how the last run went. */
export interface WorkTest {
  /** The checkout's folder. */
  dir: string;
  command: string;
  /** When the run under way started. */
  running?: number;
  last?: {
    ok: boolean;
    exit: number | null;
    ms: number;
    at: number;
    /** The commit the checkout was at, and how many files were changed and not committed. */
    head?: string;
    dirty: number;
    /** The end of what the run printed. */
    tail: string;
    /** The checkout has changed since: another commit, or other files changed. */
    stale?: boolean;
  };
}

export type WorkAsk =
  | { q: 'list' }
  | { q: 'add'; title: string; body?: string; tags?: string[]; issue?: number; plan?: string; priority?: WorkPriority }
  /** `null` takes a value away. `note` adds a line to the item's log. */
  | { q: 'update'; item: number; title?: string; body?: string; tags?: string[]; status?: WorkStatus; rank?: number; priority?: WorkPriority; issue?: number | null; plan?: string | null; progress?: WorkProgress | null; note?: string }
  | { q: 'planAdd'; title: string; body?: string }
  | { q: 'planUpdate'; plan: string; title?: string; body?: string; status?: WorkPlan['status'] }
  /** Its items stay, belonging to no plan. */
  | { q: 'planRemove'; plan: string }
  /** Says which plan an agent tab works on; null for none. */
  | { q: 'attach'; tab: string; plan: string | null }
  /** What a new session is told to carry on with a plan or an item; answered in `text`. */
  | { q: 'brief'; plan?: string; item?: number }
  | { q: 'settings'; test?: string | null; mirror?: boolean; report?: boolean; reportAfter?: number; found?: 'queue' | 'fix' }
  /** Runs the project's tests: in the checkout of a tab, or in the project's folder. */
  | { q: 'test'; tab?: string }
  | { q: 'testStop'; tab?: string }
  /** Brings the GitHub issues and the queue in line now; `text` says what was done. */
  | { q: 'mirror' }
  /** Looks through the project for what could be in the queue; writes nothing. */
  | { q: 'scan' }
  /** Brings one document the scan found in, as a plan with its open tasks as items. */
  | { q: 'scanTake'; file: string }
  /** The request to an agent for the part of the scan that takes reading and judgement. */
  | { q: 'scanBrief' }
  /** Gives the item to an agent tab: it is being done from now on, on the branch that tab's checkout is on. */
  | { q: 'give'; item: number; tab: string }
  /** What there is to look at for an item: the files that differ between where its work started and its checkout now. */
  | { q: 'review'; item: number }
  /** The user looked at an item and it is not finished: it is being done again, and its session is told what is wanted. */
  | { q: 'back'; item: number; note: string }
  /** Has the agent of a tab that is working record now where its item stands, without waiting for the clock. */
  | { q: 'ask'; tab: string }
  /** Gives an item to an agent tab and sends it there: the one named, or the next to do that the filter lets through. */
  | { q: 'send'; tab: string; item?: number; filter?: WorkFilter }
  /** Has an agent tab work through the items the filter lets through, one after the other, until none is left or it needs the user. */
  | { q: 'run'; tab: string; filter?: WorkFilter; commit?: boolean }
  /** `go` carries a paused run on with the next item, `last` ends it after the item under way, `end` ends it now (the agent is not stopped). */
  | { q: 'runSet'; how: 'go' | 'last' | 'end' }
  | { q: 'remove'; item: number };

export type ClientMsg =
  /** The stored access token, or what the user typed in the sign-in box (password or token). */
  | { type: 'auth'; token?: string; password?: string }
  /**
   * `root` is the project's folder. With `make: 'folder'` it is created (it must not exist, or be empty);
   * with `make: 'clone'` it is the folder to clone `repo` into, under its own name. `git` starts a
   * repository in a new folder, `github` also makes one on GitHub. With `id`, projectMade answers.
   */
  | { type: 'createProject'; name: string; root?: string; id?: number; make?: 'folder' | 'clone'; git?: boolean; github?: 'private' | 'public'; owner?: string; repo?: string }
  | { type: 'renameProject'; proj: string; name: string }
  /**
   * Gives a project another folder. With `rename` its folder is renamed or moved to `root` on disk;
   * without, the project is pointed at `root`, which is already there. projectMoved answers.
   */
  | { type: 'moveProject'; proj: string; root: string; rename: boolean; id: number }
  | { type: 'deleteProject'; proj: string }
  /**
   * Puts a project away (`on`), or brings it back as it was. Commands, background tasks and the screen
   * of one that is put away are ended; it is refused while an agent of it is working.
   */
  | { type: 'archiveProject'; proj: string; on: boolean }
  /** `cwd`: the folder the tab starts in, such as a worktree; the project's folder when left out. */
  /** `agent`: for an agent tab (kind "claude"), which agent; the default one when left out. */
  | { type: 'createTab'; proj: string; title?: string; kind?: TabType; cwd?: string; agent?: string }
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
  /** `screen`: the size for the project's screen, should this be the first command to need one. */
  | { type: 'run'; proj: string; tab: string; text: string; screen?: { width: number; height: number } }
  | { type: 'input'; proj: string; tab: string; data: string }
  /** Gives the running command a terminal that takes every key, as if it had asked for one. */
  | { type: 'keys'; proj: string; tab: string }
  /** Asks what the word before `pos` on a shell tab's command line could be completed to. */
  | { type: 'complete'; proj: string; tab: string; id: number; text: string; pos: number }
  | { type: 'interrupt'; proj: string; tab: string }
  | { type: 'resize'; proj: string; tab: string; cols: number; rows: number }
  /** Has the agents in these tabs carry on with the turns that a stop of the server cut off; with `dismiss`, only takes them off the list. */
  | { type: 'cutResume'; tabs: { proj: string; tab: string }[]; dismiss?: boolean }
  /** Sent while the agent is working, the message is read at its next step, or when the turn ends if the agent cannot take it sooner or `wait` asks for that. */
  | { type: 'claudeSend'; proj: string; tab: string; text: string; images?: ImageData[]; wait?: boolean }
  | { type: 'claudeUnqueue'; proj: string; tab: string; id: number }
  /** Answers to an AskUserQuestion call, keyed by question text. */
  | { type: 'claudeAnswer'; proj: string; tab: string; id: string; answers: Record<string, string> }
  /** Asks for the data of image n of the user message with this seq. */
  | { type: 'claudeImage'; proj: string; tab: string; seq: number; n: number }
  | { type: 'claudeInterrupt'; proj: string; tab: string }
  | { type: 'claudePermission'; proj: string; tab: string; id: string; decision: 'allow' | 'always' | 'deny' }
  | { type: 'claudeMode'; proj: string; tab: string; mode: string }
  /** What to do about a `signin` entry: sign in, try again as it is, allow billing per use in this project, or leave it. */
  | { type: 'claudeSignin'; proj: string; tab: string; act: 'login' | 'again' | 'api' | 'drop' }
  /** Lists a folder in a Files tab and makes it the tab's folder; without a path, the tab's current one. */
  | { type: 'fsList'; proj: string; tab: string; path?: string }
  /** Describes a file for preview and remembers it on the tab; null closes the preview. */
  | { type: 'fsOpen'; proj: string; tab: string; path: string | null }
  /** Starts showing the project's screen to this client; `displayLeave` stops it. */
  | { type: 'displayOpen'; proj: string; tab: string }
  | { type: 'displayLeave'; proj: string }
  /** Starts the project's screen at this size in pixels, or ends it and the programs on it. */
  | { type: 'displayStart'; proj: string; width: number; height: number }
  | { type: 'displayStop'; proj: string }
  | { type: 'displayInput'; proj: string; input: DisplayInput }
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
  /** Opens a web address in the project's Browser tab, making one when there is none. */
  | { type: 'browserReveal'; proj: string; url: string }
  /** Puts a command in a shell tab's command line without running it. `from` is the tab it was clicked in. */
  | { type: 'shellReveal'; proj: string; text: string; from?: string }
  /** Saves a text file. With `mtime`, only if the file still has that modification time. */
  | { type: 'fsWrite'; proj: string; tab: string; path: string; text: string; mtime?: number }
  /** `model: null` goes back to Claude Code's default. */
  | { type: 'claudeModel'; proj: string; tab: string; model: string | null }
  /** Files tabs: `path` is the folder for mkdir and create, the item for rename and delete; `name` the new name. */
  | { type: 'fsOp'; proj: string; tab: string; op: 'mkdir' | 'create' | 'rename' | 'delete'; path: string; name?: string }
  /** Without a tab, the checkout in the project's folder. `quiet`: do not ask the remote for news on this account. */
  | { type: 'gitStatus'; proj: string; tab?: string; quiet?: boolean }
  | { type: 'gitDiff'; proj: string; tab: string; path: string }
  | { type: 'gitBranches'; proj: string; tab?: string; id: number }
  /** The commits of the current branch, newest first; `skip` leaves out that many for the next page. */
  /** `path`: only the commits that changed this file. */
  | { type: 'gitLog'; proj: string; tab?: string; id: number; skip?: number; path?: string }
  /** All checkouts and local branches of the project's repository, with the work in each. */
  | { type: 'gitOverview'; proj: string; id: number }
  /** What a local branch adds to the default branch: its commits, and the files they change. */
  | { type: 'gitBranchWork'; proj: string; id: number; branch: string }
  /** Changes tabs: shows another checkout of the repository, by its folder. */
  | { type: 'changesDir'; proj: string; tab: string; path: string }
  /**
   * A difference to read. With `hash`, one commit: its message and what it changed. With `from` and
   * `to` (snapshots of a Claude turn) and `path`, what changed in that file between them. With `path`
   * alone, the file's uncommitted changes.
   */
  | { type: 'gitShow'; proj: string; tab?: string; id: number; hash?: string; from?: string; to?: string; path?: string }
  /** The files that differ between two snapshots. */
  | { type: 'gitRange'; proj: string; tab?: string; id: number; from: string; to: string }
  /** The files of the project's repository, for finding one by name. */
  | { type: 'gitFiles'; proj: string; id: number }
  /** A picture of a Browser tab's page and what it wrote to its console. */
  | { type: 'browserShot'; proj: string; tab: string; id: number }
  /** Asks Claude to write a commit message for the changes in `paths`, or all of them. */
  /** Asks Claude for a commit message. With `unless`, the mark of the changes an earlier one was written for, nothing is written while they are the same. */
  | { type: 'gitMessage'; proj: string; tab?: string; id: number; paths?: string[]; unless?: string }
  /** Answered by gitDone, and by a fresh gitStatus. */
  | { type: 'gitOp'; proj: string; tab?: string; id: number; ask: GitAsk }
  /** Answered by ghAnswer. The account question needs no project. */
  | { type: 'gh'; proj?: string; tab?: string; id: number; ask: GhAsk }
  /** Answered by xciteAnswer. */
  | { type: 'xcite'; proj: string; id: number; ask: XciteAsk }
  /** Answered by backendAnswer. */
  | { type: 'backend'; proj: string; id: number; dir?: string; ask: BackendAsk }
  /** Reads or changes the project's work queue. Answered by workAnswer. */
  | { type: 'work'; proj: string; id: number; ask: WorkAsk }
  /** Asks whether a newer lightshell is there; `fresh` looks now instead of taking what was found lately. Answered by update. */
  | { type: 'updateCheck'; fresh?: boolean }
  /** Brings lightshell up to date and restarts it; with `build` only builds what is there first, with `restartOnly` just restarts it. Everything running in tabs stops. */
  /** `whenIdle`: not before every agent has finished its turn; none starts a new one meanwhile. `cancel` calls that wait off. */
  | { type: 'updateRun'; restartOnly?: boolean; build?: boolean; whenIdle?: boolean; cancel?: boolean }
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
  /** Sent to everyone as an update goes on; `problem` only to who asked for something that was refused. */
  | { type: 'update'; state: UpdateState; problem?: string }
  /** Answer to dirList: the folders in `path`. On Windows '' lists the drives. */
  | { type: 'dirListed'; id: number; path: string; parent: string | null; folders: { name: string; path: string }[]; truncated: boolean; error?: string }
  /** Answer to setPassword. On success `token` is the new access token, for this browser to keep. */
  | { type: 'passwordSet'; ok: boolean; error?: string; token?: string; hasPassword: boolean }
  /** The networks and what is decided about each; sent only to browsers on the server's own computer. */
  | { type: 'lan'; networks: NetworkView[]; port: number }
  | { type: 'projects'; projects: ProjectView[]; archived: ArchivedProject[] }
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
  /** `movedFrom`: the tab's folder is gone, and it was just turned to the project's; this is where it was. */
  | ({ type: 'gitStatus'; proj: string; tab?: string; movedFrom?: string } & RepoStatus)
  | { type: 'gitBranches'; proj: string; id: number; list: GitBranch[]; error?: string }
  /**
   * How a gitOp went. `text` says what was done. `diverged`: a pull needs to be told how to join the
   * two sides. `conflicts`: the files both sides changed. `url`: the repository or pull request made.
   * `unmerged`: the branch was not deleted because it has commits that are nowhere else.
   */
  | { type: 'gitDone'; proj: string; tab?: string; id: number; op: GitAsk['op']; ok: boolean; text?: string; error?: string; diverged?: boolean; conflicts?: string[]; url?: string; unmerged?: boolean }
  | {
      type: 'workAnswer';
      id: number;
      ok: boolean;
      error?: string;
      items?: WorkItem[];
      item?: WorkItem;
      plans?: WorkPlan[];
      plan?: WorkPlan;
      settings?: WorkSettings;
      /** The test command lightshell would use when none is set, from what the project holds. */
      testGuess?: string;
      tests?: WorkTest[];
      /** When the mirror last ran, and what went wrong with it. */
      mirror?: { at: number; error?: string };
      text?: string;
      folder?: string;
      review?: WorkReview;
      /** The queue being worked through by an agent, or how that last went. */
      run?: WorkRun;
      /** What each agent tab of the project is seen doing in its turn, or was in its last, by tab; also of tabs with no item. */
      seen?: Record<string, WorkActivity>;
      scan?: WorkScan;
    }
  /** The project's work queue changed: an item was added, changed or removed, here or in its files. */
  | { type: 'workChanged'; proj: string }
  | {
      type: 'ghAnswer';
      id: number;
      ok: boolean;
      error?: string;
      account?: GhAccount;
      issues?: GhIssue[];
      issue?: GhIssueDetail;
      /** null: the branch has no pull request. */
      pull?: GhPull | null;
      pulls?: GhPull[];
      pullDetail?: GhPullDetail;
      diff?: string;
      clipped?: boolean;
      log?: string;
      url?: string;
      runs?: GhRun[];
      run?: GhRunDetail;
      workflows?: GhWorkflow[];
      /** The text of a workflow file. */
      text?: string;
    }
  | { type: 'gitLog'; id: number; ok: boolean; commits: GitCommit[]; more: boolean; error?: string }
  | { type: 'gitShow'; id: number; ok: boolean; body: string; diff: string; clipped: boolean; error?: string }
  | { type: 'gitRange'; id: number; ok: boolean; files: GitFile[]; error?: string }
  | { type: 'gitOverview'; id: number; ok: boolean; defaultBranch?: string; checkouts: CheckoutState[]; branches: LooseBranch[]; error?: string }
  /** `from` and `to` are the two commits to compare for a file's difference, with gitShow. */
  | { type: 'gitBranchWork'; id: number; ok: boolean; from: string; to: string; files: GitFile[]; commits: GitCommit[]; error?: string }
  | { type: 'gitFiles'; id: number; ok: boolean; root?: string; files: string[]; truncated?: boolean; error?: string }
  | { type: 'browserShot'; id: number; ok: boolean; image?: ImageData; console?: string; url?: string; title?: string; error?: string }
  /** `sig` marks the changes the message is for; `from` says what besides the changes it was written from. */
  | { type: 'gitMessage'; id: number; ok: boolean; text?: string; error?: string; sig?: string; same?: boolean; from?: { issue?: number; turns: number } }
  /** `need`: what is missing before the user is signed in. `note`: something to tell them about it. */
  | { type: 'xciteAnswer'; id: number; ok: boolean; error?: string; state?: XciteState; need?: 'code' | 'verify' | 'approval'; note?: string; made?: XciteMade }
  | BackendAnswer
  /** The project's backend is not what it was: a sandbox was made, or functions and rules came to it. */
  | { type: 'backendChanged'; proj: string }
  /** Answer to a createProject that had an id. `warning`: the project was made, but not all that was asked. */
  | { type: 'projectMade'; id: number; ok: boolean; proj?: string; error?: string; warning?: string }
  /** Answer to moveProject. `warning`: the project has its new folder, but not everything came along. */
  | { type: 'projectMoved'; id: number; ok: boolean; root?: string; error?: string; warning?: string }
  | { type: 'gitDiff'; proj: string; tab: string; path: string; diff: string; clipped: boolean; error?: string }
  | { type: 'completed'; proj: string; tab: string; id: number; from: number; to: number; items: { insert: string; label: string; dir?: boolean }[] }
  /** A full-screen program took over (`open`), drew something (`data`), or gave the screen back (`close`). Not stored. */
  | { type: 'term'; proj: string; tab: string; seq: number; open?: boolean; data?: string; close?: boolean }
  /**
   * How the running command reads its keyboard changed. `hidden`: it wants a password, so what is
   * typed must not be shown. `keys`: it reads single keys (ssh, a REPL), so it gets a terminal, which
   * starts from `replay`, what the command printed so far; this lasts until the command ends.
   */
  | { type: 'ttyMode'; proj: string; tab: string; seq: number; mode: 'line' | 'hidden' | 'keys'; replay?: string }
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
  /** The limits of the plan an agent runs on; they are the account's, so every tab of that agent shares them. */
  | { type: 'claudeQuota'; quota: ClaudeQuota | null; agent: string }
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
      /** The folder is in a git repository; its entries then say what changed. */
      repo?: boolean;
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
  /** A project's screen started, ended (null), or could not be started (`error`). */
  | { type: 'displayState'; proj: string; state: DisplayState | null; error?: string }
  /** Parts of a screen that changed: `rects` are x, y, width, height; `data` their RGBA pixels in turn, deflated, in base64. */
  | { type: 'displayFrame'; proj: string; width: number; height: number; full: boolean; rects: number[][]; data: string }
  /** A JPEG of the page, base64; sent only to clients showing the tab. */
  | { type: 'browserFrame'; proj: string; tab: string; data: string; width: number; height: number }
  /** Answers fsReveal: the Files tab that now shows the path. */
  | { type: 'fsRevealed'; proj: string; tab: string }
  /** Answers browserReveal: the Browser tab that is opening the address. */
  /** Also sent to who ran a command when it opened a window: the Display tab; `from` is the shell tab, and only who still looks at that is taken there. */
  | { type: 'tabRevealed'; proj: string; tab: string; from?: string }
  /** Answers shellReveal: the shell tab to show, and what to put in its command line. */
  | { type: 'shellDraft'; proj: string; tab: string; text: string }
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
