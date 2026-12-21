import { goto } from '$app/navigation';
import type { ContentId } from '$shared/content/types.js';

import {
  isExtensionRuntimeOrigin,
  onExtensionFrameMessage,
  postExtensionReady,
  postSeekRequest
} from './extension-message-bridge.js';
import { updatePlayback } from './player.svelte.js';

const EXT_ATTR = 'data-resonote-ext';
const ACTION_ATTR = 'data-resonote-action';

let extensionMode = $state(false);
let sidePanelOrigin: string | null = null;
let extensionListenerCleanup: (() => void) | null = null;

export function isExtensionMode(): boolean {
  return extensionMode;
}

export function detectExtension(): boolean {
  return document.documentElement.hasAttribute(EXT_ATTR);
}

function isFramedParentSource(source: MessageEventSource | null): boolean {
  return window.parent !== window && source === window.parent;
}

export function initExtensionListener(): void {
  if (extensionListenerCleanup) return;

  extensionListenerCleanup = onExtensionFrameMessage(
    (message, origin) => {
      if (!sidePanelOrigin) {
        sidePanelOrigin = origin;
      }
      if (origin !== sidePanelOrigin) return;

      switch (message.type) {
        case 'resonote:extension-mode':
          extensionMode = true;
          break;
        case 'resonote:update-playback': {
          const { position, duration, isPaused } = message;
          updatePlayback(position, duration, isPaused);
          break;
        }
        case 'resonote:navigate': {
          void goto(message.path);
          break;
        }
        case 'resonote:extension-ready':
          // Sent by the app itself to the side panel; nothing to do here
          break;
        case 'resonote:seek-request':
          // Handled by the side panel, not the web app frame
          break;
      }
    },
    {
      acceptOrigin: isExtensionRuntimeOrigin,
      // Only the embedding parent (the side panel) may drive the app; top-level pages
      // and other windows are ignored.
      acceptSource: isFramedParentSource
    }
  );

  // The side panel posts its handshake on iframe `load`, which can fire before this
  // listener exists (it is registered via dynamic import). Announce readiness so the
  // panel re-sends it.
  if (window.parent !== window) {
    postExtensionReady(window.parent);
  }
}

export function sendSeekRequest(position: number): void {
  if (!extensionMode || !sidePanelOrigin) return;
  postSeekRequest(window.parent, sidePanelOrigin, position);
}

export function requestOpenContent(contentId: ContentId, siteUrl: string): void {
  document.documentElement.setAttribute(
    ACTION_ATTR,
    JSON.stringify({
      type: 'resonote:open-content',
      contentId,
      siteUrl
    })
  );
}
