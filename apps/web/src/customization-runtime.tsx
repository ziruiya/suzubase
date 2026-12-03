import { useEffect, useRef, useState } from 'react';
import { api, type Session } from './api';

type Bootstrap = {
  protocol: 'suzubase.customization.v1';
  appId: string;
  sessionId: string;
  resources: { id: string; kind: 'javascript' | 'css'; mimeType: string; sha256: string; version: number; content?: string }[];
};

type FieldSetDecision = { ok: true; value: string } | { ok: false; reason: string };
type Props = {
  appId: string;
  session: Session;
  event: 'record.list.show' | 'record.detail.show' | 'record.edit.show' | 'record.edit.submit' | 'record.edit.submit.success';
  payload: Record<string, unknown>;
  active?: boolean;
  stylesEnabled?: boolean;
  desktopSupported?: boolean;
  onFieldSet?: (fieldId: string, value: unknown) => FieldSetDecision;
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

function scopeSelectorList(selectorText: string, scope: string) {
  const selectors: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = 0; index < selectorText.length; index += 1) {
    const character = selectorText[index]!;
    if (escaped) { escaped = false; continue; }
    if (character === '\\') { escaped = true; continue; }
    if (quote) {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (character === '(' || character === '[') depth += 1;
    else if (character === ')' || character === ']') depth -= 1;
    else if (character === ',' && depth === 0) {
      selectors.push(selectorText.slice(start, index).trim());
      start = index + 1;
    }
  }
  selectors.push(selectorText.slice(start).trim());
  if (selectors.some((selector) => !selector)) throw new Error('Invalid customization selector');
  return selectors.map((selector) => `${scope} ${selector}`).join(', ');
}

function scopedCssText(content: string, appId: string) {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(content);
  const scope = `[data-customization-app="${CSS.escape(appId)}"]`;
  const serialize = (rules: CSSRuleList): string => Array.from(rules).map((rule) => {
    if (rule.type === CSSRule.STYLE_RULE) {
      const styleRule = rule as CSSStyleRule;
      if (['position', 'z-index', 'inset', 'inset-block', 'inset-inline', 'top', 'right', 'bottom', 'left',
        'transform', 'translate', 'scale', 'rotate', 'perspective'].some((property) => styleRule.style.getPropertyValue(property))) {
        throw new Error('Customization CSS cannot position or layer application content');
      }
      return `${scopeSelectorList(styleRule.selectorText, scope)} { ${styleRule.style.cssText} }`;
    }
    if (rule.type === CSSRule.MEDIA_RULE || rule.type === CSSRule.SUPPORTS_RULE) {
      const groupingRule = rule as CSSGroupingRule;
      const condition = rule.type === CSSRule.MEDIA_RULE
        ? (rule as CSSMediaRule).conditionText : (rule as CSSSupportsRule).conditionText;
      return `${condition} { ${serialize(groupingRule.cssRules)} }`;
    }
    throw new Error('Unsupported customization CSS rule');
  }).join('\n');
  return serialize(sheet.cssRules);
}

export function CustomizationRuntime({
  appId, session, event, payload, active = true, stylesEnabled = true, desktopSupported = true,
  onFieldSet, onSubmitRequest,
}: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const frameTimeout = useRef<number | undefined>(undefined);
  const resourceFingerprint = useRef<string | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [scopedStyles, setScopedStyles] = useState('');
  const sessionId = useRef(randomSessionId());
  const applicationPayload = useRef(payload);
  const handlers = useRef({ onFieldSet, onSubmitRequest, event, payload });
  const readOnlySuccess = useRef(false);
  const frameReadySessionId = useRef<string | undefined>(undefined);
  const identityKey = `${session.profile.tenantId}:${session.profile.userId}:${session.token}`;

  handlers.current = { onFieldSet, onSubmitRequest, event, payload };
  applicationPayload.current = payload;
  readOnlySuccess.current = event === 'record.edit.submit.success';

  useEffect(() => {
    sessionId.current = randomSessionId();
    resourceFingerprint.current = undefined;
    frameReadySessionId.current = undefined;
    if (frame.current) frame.current.srcdoc = '';
    setScopedStyles('');
    setFailed(false);
  }, [appId, identityKey]);

  useEffect(() => {
    if (!active || !desktopSupported) {
      setBusy(false);
      setScopedStyles('');
      if (frame.current) frame.current.srcdoc = '';
      frameReadySessionId.current = undefined;
      return;
    }
    if (!SAFE_EVENTS.has(event) || typeof crypto.randomUUID !== 'function') {
      setFailed(true);
      setBusy(false);
      return;
    }
    let cancelled = false;
    let timedOut = false;
    const bootstrapTimeout = window.setTimeout(() => {
      if (!cancelled) {
        timedOut = true;
        setFailed(true);
        setBusy(false);
        if (frame.current) frame.current.srcdoc = '';
      }
    }, 8000);
    const currentSessionId = sessionId.current;
    setFailed(false);
    setBusy(true);
    void api<Bootstrap>(`/apps/${appId}/customization/bootstrap?session=${encodeURIComponent(currentSessionId)}`, session.token,
      { cache: 'no-store' })
      .then(async (bootstrap) => {
        if (cancelled || timedOut || bootstrap.appId !== appId || bootstrap.sessionId !== currentSessionId) return;
        resourceFingerprint.current = bootstrap.resources.map(({ id, version, sha256 }) =>
          `${id}:${version}:${sha256}`).join('|');
        const scripts = bootstrap.resources.filter(({ kind }) => kind === 'javascript');
        const styles = bootstrap.resources.filter(({ kind }) => kind === 'css');
        const stylesWithContent = await Promise.all(styles.map(async (resource) => {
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
        const css = stylesWithContent.map(({ content = '' }) => scopedCssText(content, appId)).join('\n');
        if (cancelled || timedOut) return;
        setScopedStyles(css);
        if (scripts.length === 0) {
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
        if (cancelled || timedOut) return;
        const serializedScripts = scriptsWithContent.map(({ sha256, content = '' }) =>
          `/*${sha256}*/\ntry { ${content}\n } catch (_) { parent.postMessage({ protocol:'suzubase.customization.v1', appId:${JSON.stringify(appId)}, sessionId:${JSON.stringify(currentSessionId)}, requestId:'error', type:'customization.error' }, '*'); }`).join('\n');
        const readyEnvelope = JSON.stringify({
          protocol: 'suzubase.customization.v1',
          appId,
          sessionId: currentSessionId,
          requestId: `ready-${crypto.randomUUID()}`,
          type: 'customization.ready',
        });
        const bridgePrelude = `
          const __bridge = ${JSON.stringify({
            protocol: 'suzubase.customization.v1', appId, sessionId: currentSessionId,
            parentOrigin: window.location.origin,
          })};
          const __reportError = () => parent.postMessage({ ...__bridge, requestId: 'error', type: 'customization.error' }, '*');
          window.addEventListener('error', __reportError);
          window.addEventListener('unhandledrejection', __reportError);
          window.suzubase = Object.freeze({
            setField(fieldId, value) {
              parent.postMessage({ ...__bridge, requestId: crypto.randomUUID(), type: 'customization.field.set.request', fieldId, value }, '*');
            },
            submit() {
              parent.postMessage({ ...__bridge, requestId: crypto.randomUUID(), type: 'customization.submit.request', payload: {} }, '*');
            }
          });
          window.addEventListener('message', (message) => {
            if (message.origin !== __bridge.parentOrigin || message.source !== parent) return;
            const envelope = message.data;
            if (!envelope || envelope.protocol !== __bridge.protocol || envelope.appId !== __bridge.appId || envelope.sessionId !== __bridge.sessionId) return;
            window.dispatchEvent(new CustomEvent('suzubase', { detail: envelope }));
          });
        `;
        const srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"></head><body><script>${bridgePrelude};${serializedScripts.replace(/<\/script/gi, '<\\/script')};parent.postMessage(${readyEnvelope},'*');</script></body></html>`;
        window.clearTimeout(bootstrapTimeout);
        frameTimeout.current = window.setTimeout(() => {
          if (!cancelled && frameReadySessionId.current !== currentSessionId) {
            setFailed(true);
            setBusy(false);
            if (frame.current) frame.current.srcdoc = '';
          }
        }, 8000);
        if (frame.current) frame.current.srcdoc = srcdoc;
      })
      .catch(() => {
        if (!cancelled) { setFailed(true); setBusy(false); }
      })
      .finally(() => window.clearTimeout(bootstrapTimeout));
    return () => {
      cancelled = true;
      window.clearTimeout(bootstrapTimeout);
      if (frameTimeout.current !== undefined) window.clearTimeout(frameTimeout.current);
    };
  }, [active, appId, desktopSupported, identityKey, session.token]);

  useEffect(() => {
    if (!active || !desktopSupported) return;
    const currentSessionId = sessionId.current;
    let cancelled = false;
    const poll = window.setInterval(() => {
      const invalidate = () => {
        if (cancelled || currentSessionId !== sessionId.current || resourceFingerprint.current === undefined) return;
        resourceFingerprint.current = undefined;
        frameReadySessionId.current = undefined;
        if (frame.current) frame.current.srcdoc = '';
        setScopedStyles('');
        setFailed(true);
        setBusy(false);
        window.clearInterval(poll);
      };
      void api<Bootstrap>(`/apps/${appId}/customization/bootstrap?session=${encodeURIComponent(currentSessionId)}`, session.token,
        { cache: 'no-store' })
        .then((bootstrap) => {
          if (cancelled || currentSessionId !== sessionId.current || resourceFingerprint.current === undefined) return;
          const fingerprint = bootstrap.resources.map(({ id, version, sha256 }) =>
            `${id}:${version}:${sha256}`).join('|');
          if (fingerprint === resourceFingerprint.current) return;
          invalidate();
        })
        .catch(invalidate);
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
    };
  }, [active, appId, desktopSupported, identityKey, session.token]);

  useEffect(() => {
    if (!stylesEnabled || !scopedStyles) return;
    const style = document.createElement('style');
    style.dataset.suzubaseCustomization = appId;
    style.textContent = scopedStyles;
    document.head.append(style);
    return () => style.remove();
  }, [appId, scopedStyles, stylesEnabled]);

  useEffect(() => {
    function receive(message: MessageEvent) {
      if (!frame.current || message.source !== frame.current.contentWindow) return;
      if (message.origin !== 'null') return;
      if (!message.data || typeof message.data !== 'object') return;
      const envelope = message.data as Record<string, unknown>;
      if (envelope.protocol !== 'suzubase.customization.v1') return;
      if (envelope.sessionId !== sessionId.current || envelope.appId !== appId) return;
      const requestId = typeof envelope.requestId === 'string' ? envelope.requestId : undefined;
      if (envelope.type === 'customization.error') {
        setFailed(true);
        setBusy(false);
        return;
      }
      if (envelope.type === 'customization.ready') {
        if (frameTimeout.current !== undefined) {
          window.clearTimeout(frameTimeout.current);
          frameTimeout.current = undefined;
        }
        frameReadySessionId.current = sessionId.current;
        setBusy(false);
        frame.current.contentWindow?.postMessage({
          protocol: 'suzubase.customization.v1',
          appId,
          sessionId: sessionId.current,
          requestId: `event-${crypto.randomUUID()}`,
          type: handlers.current.event,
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
        const decision = fieldId ? handlers.current.onFieldSet?.(fieldId, envelope.value) : undefined;
        const accepted = decision?.ok === true;
        frame.current.contentWindow?.postMessage({
          protocol: 'suzubase.customization.v1', appId, sessionId: sessionId.current,
          requestId, fieldId,
          type: accepted ? 'customization.field.set.accepted' : 'customization.field.set.rejected',
          ...(accepted ? { value: decision.value } : { reason: decision?.reason ?? 'field-not-editable' }),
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
        const accepted = handlers.current.onSubmitRequest?.(applicationPayload.current) ?? false;
        frame.current.contentWindow?.postMessage({
          protocol: 'suzubase.customization.v1', appId, sessionId: sessionId.current,
          requestId, type: accepted ? 'customization.submit.accepted' : 'customization.submit.rejected',
          ...(accepted ? {} : { reason: 'submit-not-ready' }),
        }, '*');
      }
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [appId, identityKey]);

  useEffect(() => {
    if (frameReadySessionId.current !== sessionId.current || !frame.current) return;
    frame.current.contentWindow?.postMessage({
      protocol: 'suzubase.customization.v1',
      appId,
      sessionId: sessionId.current,
      requestId: `event-${crypto.randomUUID()}`,
      type: event,
      payload: applicationPayload.current,
      readOnly: readOnlySuccess.current,
    }, '*');
  }, [appId, event]);

  return <section aria-label="Desktop customization" className="customization-runtime">
    {busy && active && desktopSupported && <p role="status">Loading isolated customization…</p>}
    {!desktopSupported && <p role="status">Customization is disabled on mobile screens.</p>}
    {failed && <p role="alert">Customization is unavailable; the normal page remains active.</p>}
    <iframe
      ref={frame}
      title="SuzuBase isolated customization"
      sandbox="allow-scripts"
      style={{ display: 'none', width: 0, height: 0, border: 0 }}
    />
  </section>;
}
