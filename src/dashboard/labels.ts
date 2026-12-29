/**
 * The dashboard's words that the user guide quotes (`docs/user/cloud.md`): button labels, menu items, card titles and
 * the push target picker's steps; *(featured)* the Artist profile card's fields and the Featured works card's buttons.
 * The components use these constants, and `src/ui/panels/docs/cloud.test.ts` checks that the guide quotes each one word
 * for word — rename one here and that test fails until the guide follows. Pure.
 */

import { say } from '../ui/brand';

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
  /**
   * New project's choice of what to start from (spec §13.8 New project from a template; *(M7, zip)* always shown, it was
   * "Template"): Empty project, the configured templates, Upload a .zip.
   */
  startFrom: 'Start from',
  /** The built-in choice, always first and the default: halugraph's starter files. */
  emptyProject: 'Empty project',
  /** *(M7, zip; spec §13.15)* The last choice of Start from: a project from a `.zip` the browser sends. */
  uploadZip: 'Upload a .zip',
  /** *(M7, zip)* Its file picker. */
  chooseZip: 'Choose .zip…',
  /** *(M7, zip)* The project's ⋮ item: the Download .zip dialog. */
  downloadZip: 'Download .zip…',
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
  // (mobile first) the Settings card, and the phone form's screens (with Projects, Workspace and Settings)
  settings: 'Settings',
  publishing: 'Publishing',
  // (spec §13.3 Sign-up with a CD-Key) the Password card (its title is `password`)
  currentPassword: 'Current password',
  newPassword: 'New password',
  changePassword: 'Change password',
  // (spec §13.13) publishing: the project's ⋮ item and its site dialog, the side card, the admin page's Published sites
  publishedSite: 'Published site…',
  publishLatest: 'Publish latest build',
  republishLatest: 'Republish latest build',
  unpublish: 'Unpublish…',
  makeDefault: 'Make this my default site',
  publishedSites: 'Published sites',
  blockPublishing: 'Block publishing',
  unblockPublishing: 'Unblock',
  // (featured, spec §13.16) the Artist profile card, the admin page's Featured works card and its pin buttons
  artistProfile: 'Artist profile',
  artistName: 'Artist name',
  homepage: 'Homepage',
  noFeature: "Don't feature my works",
  featuredWorks: 'Featured works',
  pin: 'Pin',
  unpin: 'Unpin',
  approve: 'Approve',
  moveUp: 'Move up',
  moveDown: 'Move down',
  moveTo: 'Move to…',
  makeHero: 'Make hero',
  // (assistants, spec §13.19) the Connected assistants card (with `connect` and `disconnect`) and the consent page
  assistants: 'Connected assistants',
  copyAddress: 'Copy address',
  notYou: 'Not you?',
} as const;

/** The push target picker's steps (spec §13.8 "Target"), in order. */
export const TARGET_STEPS = ['Create an empty repository on GitHub', say('Install the halugraph app on it'), 'Pick it below and press Connect'] as const;

/** What step 2 says to choose on GitHub's install page. */
export const ONLY_SELECT = 'Only select repositories';
