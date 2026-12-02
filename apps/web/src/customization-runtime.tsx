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
  onFieldSet?: (fieldId: string, value: string | null) => boolean;
  onSubmitRequest?: (payload: Record<string, unknown>) => boolean;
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

export function CustomizationRuntime({ appId, session, event, payload, onFieldSet, onSubmitRequest }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const sessionId = useRef(randomSessionId());
  const applicationPayload = useRef(payload);
  const readOnlySuccess = useRef(false);
  const identityKey = `${session.profile.tenantId}:${session.profile.userId}:${session.token}`;

  useEffect(() => {
    sessionId.current = randomSessionId();
    applicationPayload.current = payload;
    readOnlySuccess.current = event === 'record.edit.submit.success';
    if (frame.current) frame.current.srcdoc = '';
  }, [appId, identityKey, event, onFieldSet, onSubmitRequest]);

  useEffect(() => { applicationPayload.current = payload; }, [payload]);
  useEffect(() => {
    readOnlySuccess.current = event === 'record.edit.submit.success';
  }, [event]);

  useEffect(() => {
    if (!SAFE_EVENTS.has(event) || typeof crypto.randomUUID !== 'function') {
      setFailed(true);
      setBusy(false);
      return;
    }
    let cancelled = false;
    const timeout = window.setTimeout(() => { if (!cancelled) { setFailed(true); setBusy(false); } }, 8000);
    void api<Bootstrap>(`/apps/${appId}/customization/bootstrap?session=${encodeURIComponent(sessionId.current)}`, session.token)
      .then(async (bootstrap) => {
        if (cancelled) return;
        const scripts = bootstrap.resources.filter(({ kind }) => kind === 'javascript');
        const styles = bootstrap.resources.filter(({ kind }) => kind === 'css');
        if (scripts.length + styles.length === 0) {
          setBusy(false);
          return;
        }
        const scriptsWithContent = await Promise.all(scripts.map(async (resource) => {
          if (resource.content !== undefined) return resource;
          const capability = (bootstrap as Bootstrap & { capability?: string }).capability ?? '';
          const response = await fetch(`/api/customization/resource/${encodeURIComponent(appId)}/${encodeURIComponent(resource.id)}?token=${encodeURIComponent(capability)}`, {
            headers: { Authorization: `Bearer ${session.token}` },
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!response.ok) throw new Error('Customization resource unavailable');
          return { ...resource, content: await response.text() };
        }));
        const serializedStyles = styles.map(({ sha256, content = '' }) =>
          `/* ${sha256} */\n${content}`).join('\n');
        const serializedScripts = scriptsWithContent.map(({ sha256, content = '' }) =>
          `/*${sha256}*/\ntry { ${content}\n } catch (error) { parent.postMessage({ protocol:'suzubase.customization.v1', appId:${JSON.stringify(appId)}, sessionId:${JSON.stringify(sessionId.current)}, requestId:'error', type:'customization.error', error:String(error) }, '*'); }`).join('\n');
        const readyEnvelope = JSON.stringify({
          protocol: 'suzubase.customization.v1',
          appId,
          sessionId: sessionId.current,
          requestId: `ready-${crypto.randomUUID()}`,
          type: 'customization.ready',
        });
        const bridgePrelude = `
          const __bridge = ${JSON.stringify({ protocol: 'suzubase.customization.v1', appId, sessionId: sessionId.current })};
          window.suzubase = Object.freeze({
            setField(fieldId, value) {
              parent.postMessage({ ...__bridge, requestId: crypto.randomUUID(), type: 'customization.field.set.request', fieldId, value }, '*');
            },
            submit() {
              parent.postMessage({ ...__bridge, requestId: crypto.randomUUID(), type: 'customization.submit.request', payload: {} }, '*');
            }
          });
          window.addEventListener('message', (message) => {
            if (message.origin !== 'null' || message.source !== parent) return;
            const envelope = message.data;
            if (!envelope || envelope.protocol !== __bridge.protocol || envelope.appId !== __bridge.appId || envelope.sessionId !== __bridge.sessionId) return;
            window.dispatchEvent(new CustomEvent('suzubase', { detail: envelope }));
          });
        `;
        const srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><style>${serializedStyles.replace(/<\/style/gi, '<\\/style')}</style></head><body><script>${bridgePrelude};${serializedScripts.replace(/<\/script/gi, '<\\/script')};parent.postMessage(${readyEnvelope},'*');</script></body></html>`;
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
      const requestId = typeof envelope.requestId === 'string' ? envelope.requestId : undefined;
      if (envelope.type === 'customization.ready') {
        frame.current.contentWindow?.postMessage({
          protocol: 'suzubase.customization.v1',
          appId,
          sessionId: sessionId.current,
          requestId: `event-${crypto.randomUUID()}`,
          type: event,
          payload: applicationPayload.current,
          readOnly: readOnlySuccess.current,
        }, '*');
        return;
      }
      if (envelope.type === 'customization.field.set.request') {
        if (readOnlySuccess.current) {
          frame.current.contentWindow?.postMessage({
            protocol: 'suzubase.customization.v1', appId, sessionId: sessionId.current,
            requestId, type: 'customization.field.set.rejected', reason: 'submit-success-is-read-only',
          }, '*');
          return;
        }
        const fieldId = typeof envelope.fieldId === 'string' ? envelope.fieldId : '';
        const value = envelope.value === null ? null : typeof envelope.value === 'string' ? envelope.value : undefined;
        const accepted = Boolean(fieldId && value !== undefined && onFieldSet?.(fieldId, value));
        frame.current.contentWindow?.postMessage({
          protocol: 'suzubase.customization.v1', appId, sessionId: sessionId.current,
          requestId, type: accepted ? 'customization.field.set.accepted' : 'customization.field.set.rejected',
          ...(accepted ? { fieldId, value } : { reason: 'field-not-editable' }),
        }, '*');
        return;
      }
      if (envelope.type === 'customization.submit.request') {
        if (readOnlySuccess.current) {
          frame.current.contentWindow?.postMessage({
            protocol: 'suzubase.customization.v1', appId, sessionId: sessionId.current,
            requestId, type: 'customization.submit.rejected', reason: 'submit-success-is-read-only',
          }, '*');
          return;
        }
        const accepted = onSubmitRequest?.(applicationPayload.current) ?? false;
        frame.current.contentWindow?.postMessage({
          protocol: 'suzubase.customization.v1', appId, sessionId: sessionId.current,
          requestId, type: accepted ? 'customization.submit.accepted' : 'customization.submit.rejected',
          ...(accepted ? {} : { reason: 'submit-not-ready' }),
        }, '*');
      }
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [appId, identityKey, event]);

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
