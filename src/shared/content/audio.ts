// @public — Stable API for route/component/feature consumers
import type { ContentId, ContentProvider } from '$shared/content/types.js';
import { fromBase64url, toBase64url } from '$shared/content/url-utils.js';
import { sanitizeUrl } from '$shared/utils/url.js';

const AUDIO_EXTENSIONS = /\.(mp3|m4a|ogg|wav|opus|flac|aac)$/i;

export class AudioProvider implements ContentProvider {
  readonly platform = 'audio';
  readonly displayName = 'Audio';
  readonly requiresExtension = false;

  parseUrl(url: string): ContentId | null {
    if (!url) return null;

    const withoutQuery = url.split('?')[0].split('#')[0];
    if (!AUDIO_EXTENSIONS.test(withoutQuery)) {
      return null;
    }

    return {
      platform: this.platform,
      type: 'track',
      id: toBase64url(url)
    };
  }

  toNostrTag(contentId: ContentId): [string, string] {
    const decodedUrl = fromBase64url(contentId.id);
    if (decodedUrl === null) throw new Error(`Failed to decode audio URL from id: ${contentId.id}`);
    return [`audio:${contentId.type}:${decodedUrl}`, decodedUrl];
  }

  contentKind(contentId?: ContentId): string {
    return `audio:${contentId?.type ?? 'track'}`;
  }

  embedUrl(contentId: ContentId): string {
    return fromBase64url(contentId.id) ?? '';
  }

  openUrl(contentId: ContentId): string {
    // The id comes from the route or a relay event and is rendered as a link.
    return sanitizeUrl(fromBase64url(contentId.id) ?? '') ?? '';
  }
}

export const audio = new AudioProvider();
