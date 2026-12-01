import { useEffect, useState } from 'react';
import { appPath, response, type Field, type Session } from './api';

/**
 * R7 wave 1 (P2): attachment thumbnails. The bytes come from the
 * authorized thumbnail endpoint (same access decision as the file
 * download), fetched with the session token and shown via an object
 * URL. Files that are not images — or thumbnails the app has switched
 * off — answer 404 and render nothing, leaving the existing download
 * affordances untouched.
 */
export function parseFileIds(value: string | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function FileThumb({ appId, fileId, size, token }: { appId: string; fileId: string; size: number; token: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let live = true;
    let objectUrl: string | undefined;
    void response(appPath(appId) + '/files/' + fileId + '/thumbnail?size=' + size, token)
      .then(async (result) => {
        objectUrl = URL.createObjectURL(await result.blob());
        if (live) setUrl(objectUrl);
        else URL.revokeObjectURL(objectUrl);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [appId, fileId, size, token]);
  if (!url) return null;
  return <img className="attachment-thumb" src={url} alt="" style={{ maxWidth: size, maxHeight: size }} />;
}

export function AttachmentThumbs({ appId, field, value, session }: {
  appId: string; field: Field; value: string | undefined; session: Session;
}) {
  const ids = parseFileIds(value);
  if (!ids.length) return null;
  const size = field.attributes?.thumbnailSize ?? 150;
  return <span className="attachment-thumbs">{ids.map((id) =>
    <FileThumb key={id} appId={appId} fileId={id} size={size} token={session.token} />)}</span>;
}
