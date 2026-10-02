/**
 * The dashboard's words that the user guide quotes (`docs/user/cloud.md`): button labels, menu items, card titles and
 * the push target picker's steps. The components use these constants, and `src/ui/panels/docs/cloud.test.ts` checks
 * that the guide quotes each one word for word — rename one here and that test fails until the guide follows. Pure.
 */

export const DASH_LABELS = {
  // header
  signOut: 'Sign out',
  // (auth: password) the sign-in page
  login: 'Login',
  password: 'Password',
  signIn: 'Sign in',
  // the Projects card
  projects: 'Projects',
  newProject: 'New project',
  importProject: 'New project from GitHub',
  open: 'Open',
  connectRepository: 'Connect a repository',
  rename: 'Rename…',
  stopProject: 'Stop',
  previewLink: 'Preview link…',
  pushTarget: 'Push target…',
  moveToTrash: 'Move to trash…',
  // dialogs
  create: 'Create',
  /** New project's choice of what to start from (spec §13.8 New project from a template); shown when templates are offered. */
  template: 'Template',
  /** The built-in choice, always first and the default: halugraph's starter files. */
  emptyProject: 'Empty project',
  /** While a template is being copied: close the dialog, the Projects card shows the rest. */
  hide: 'Hide',
  import: 'Import',
  copyLink: 'Copy link',
  rotateLink: 'Rotate link…',
  // the push target picker
  createRepo: 'Create on GitHub',
  installApp: 'Install the app',
  refreshList: 'Refresh list',
  connect: 'Connect',
  changeRepository: 'Change repository',
  disconnect: 'Disconnect',
  /** The one-click GitHub re-authorization — the project page's Push says the same (`src/ui/git/flows.ts`). */
  authorize: 'Authorize on GitHub',
  // the side cards
  workspace: 'Workspace',
  stopWorkspace: 'Stop workspace',
  restartWorkspace: 'Restart workspace',
  storage: 'Storage',
  emptyTrash: 'Empty trash',
  sessions: 'Sessions',
  endSession: 'End',
  signOutEverywhere: 'Sign out everywhere',
  aboutData: 'About your data',
  // (spec §13.13) publishing: the project's ⋮ item and its site dialog, the side card, the admin page's Published sites
  publishedSite: 'Published site…',
  publishLatest: 'Publish latest build',
  republishLatest: 'Republish latest build',
  unpublish: 'Unpublish…',
  makeDefault: 'Make this my default site',
  publishedSites: 'Published sites',
  blockPublishing: 'Block publishing',
  unblockPublishing: 'Unblock',
} as const;

/** The push target picker's steps (spec §13.8 "Target"), in order. */
export const TARGET_STEPS = ['Create an empty repository on GitHub', 'Install the halugraph app on it', 'Pick it below and press Connect'] as const;

/** What step 2 says to choose on GitHub's install page. */
export const ONLY_SELECT = 'Only select repositories';
