import { useEffect, useRef, useState } from 'react';
import { api, type Session } from './api';

type Bootstrap = {
  protocol: 'suzubase.customization.v1';
  appId: string;
  sessionId: string;
  resources: { id: string; kind: 'javascript' | 'css'; mimeType: string; sha256: string; version: number; content?: string }[];
};

type Props = {
  appId: string;
  session: Session;
  event: 'record.list.show' | 'record.detail.show' | 'record.edit.show' | 'record.edit.submit' | 'record.edit.submit.success';
  payload: Record<string, unknown>;
};

const SAFE_EVENTS = new Set([
  'record.list.show',
  'record.detail.show',
  'record.edit.show',
  'record.edit.submit',
  'record.edit.submit.success',
]);

function randomSessionId() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function CustomizationRuntime({ appId, session, event, payload }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const sessionId = useRef(randomSessionId());
  const applicationPayload = useRef(payload);

  useEffect(() => { applicationPayload.current = payload; }, [payload]);

  useEffect(() => {
    if (!SAFE_EVENTS.has(event) || typeof crypto.randomUUID !== 'function') {
      setFailed(true);
      setBusy(false);
      return;
    }
    let cancelled = false;
    const timeout = window.setTimeout(() => { if (!cancelled) { setFailed(true); setBusy(false); } }, 8000);
    void api<Bootstrap>(`/apps/${appId}/customization/bootstrap?session=${encodeURIComponent(sessionId.current)}`, session.token)
      .then((bootstrap) => {
        if (cancelled) return;
        const scripts = bootstrap.resources.filter(({ kind }) => kind === 'javascript');
        const styles = bootstrap.resources.filter(({ kind }) => kind === 'css');
        if (scripts.length + styles.length === 0) {
          setBusy(false);
          return;
        }
        const serializedStyles = styles.map(({ sha256, content = '' }) =>
          `/* ${sha256} */\n${content}`).join('\n');
        const serializedScripts = scripts.map(({ sha256, content = '' }) =>
          `/*${sha256}*/\ntry { ${content}\n } catch (error) { parent.postMessage({ protocol:'suzubase.customization.v1', appId:${JSON.stringify(appId)}, sessionId:${JSON.stringify(sessionId.current)}, requestId:'error', type:'customization.error', error:String(error) }, '*'); }`).join('\n');
        const readyEnvelope = JSON.stringify({
          protocol: 'suzubase.customization.v1',
          appId,
          sessionId: sessionId.current,
          requestId: `ready-${crypto.randomUUID()}`,
          type: 'customization.ready',
        });
        const srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><style>${serializedStyles.replace(/<\/style/gi, '<\\/style')}</style></head><body><script>${serializedScripts.replace(/<\/script/gi, '<\\/script')};parent.postMessage(${readyEnvelope},'*');</script></body></html>`;
        if (frame.current) frame.current.srcdoc = srcdoc;
        setBusy(false);
      })
      .catch(() => {
        if (!cancelled) { setFailed(true); setBusy(false); }
      })
      .finally(() => window.clearTimeout(timeout));
    return () => { cancelled = true; window.clearTimeout(timeout); };
  }, [appId, session.token, event]);

  useEffect(() => {
    function receive(message: MessageEvent) {
      if (!frame.current || message.source !== frame.current.contentWindow) return;
      if (message.origin !== 'null') return;
      if (!message.data || typeof message.data !== 'object') return;
      const envelope = message.data as Record<string, unknown>;
      if (envelope.protocol !== 'suzubase.customization.v1') return;
      if (envelope.sessionId !== sessionId.current) return;
      if (envelope.appId !== appId) return;
      if (envelope.type !== 'customization.ready') return;
      frame.current.contentWindow?.postMessage({
        protocol: 'suzubase.customization.v1',
        appId,
        sessionId: sessionId.current,
        requestId: `event-${crypto.randomUUID()}`,
        type: event,
        payload: applicationPayload.current,
      }, '*');
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [appId, event]);

  return <section aria-label="Desktop customization" className="customization-runtime">
    {busy && <p role="status">Loading isolated customization…</p>}
    {failed && <p role="alert">Customization is unavailable; the normal page remains active.</p>}
    <iframe
      ref={frame}
      title="SuzuBase isolated customization"
      sandbox="allow-scripts"
      style={{ display: 'none', width: 0, height: 0, border: 0 }}
    />
  </section>;
}
