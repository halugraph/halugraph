/**
 * Interactive tutorial (spec §7.8). App mounts `TutorialOverlay` once; Help → Tutorial calls
 * `startChatTutorial()` (the guide in the conversation), Help → Hands-on tour `startTutorial()`. See README.md in this folder.
 */
export { startChatTutorial, startTutorial, stopTutorial, useTutorial } from './controller';
export { TutorialOverlay } from './TutorialOverlay';
