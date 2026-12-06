import { useLanguage, type Translate } from './i18n';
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

const POLL_INTERVAL_MS = 10000;
const POLL_REQUEST_TIMEOUT_MS = 8000;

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

function scopeSelectorList(selectorText: string, scope: string, t: Translate) {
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
  if (selectors.some((selector) => !selector)) throw new Error(t('f1InvalidCustomizationSelector'));
  return selectors.map((selector) => `${scope} ${selector}`).join(', ');
}

function scopedCssText(content: string, appId: string, t: Translate) {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(content);
  const scope = `[data-customization-app="${CSS.escape(appId)}"]`;
  const serialize = (rules: CSSRuleList): string => Array.from(rules).map((rule) => {
    if (rule.type === CSSRule.STYLE_RULE) {
      const styleRule = rule as CSSStyleRule;
      if (['position', 'z-index', 'inset', 'inset-block', 'inset-inline', 'top', 'right', 'bottom', 'left',
        'transform', 'translate', 'scale', 'rotate', 'perspective'].some((property) => styleRule.style.getPropertyValue(property))) {
        throw new Error(t('f1CustomizationCssPositionDenied'));
      }
      return `${scopeSelectorList(styleRule.selectorText, scope, t)} { ${styleRule.style.cssText} }`;
    }
    if (rule.type === CSSRule.MEDIA_RULE || rule.type === CSSRule.SUPPORTS_RULE) {
      const groupingRule = rule as CSSGroupingRule;
      const condition = rule.type === CSSRule.MEDIA_RULE
        ? (rule as CSSMediaRule).conditionText : (rule as CSSSupportsRule).conditionText;
      return `${condition} { ${serialize(groupingRule.cssRules)} }`;
    }
    throw new Error(t('f1UnsupportedCustomizationCssRule'));
  }).join('\n');
  return serialize(sheet.cssRules);
}

function customizationFrame(appId: string, sessionId: string, scripts: Bootstrap['resources']) {
  const bridge = JSON.stringify({ protocol: 'suzubase.customization.v1', appId, sessionId });
  const channel = JSON.stringify(randomSessionId());
  const source = `
    const window = self;
    const { document, reportError: __reportError } = (() => {
      const bridge = ${bridge};
      const post = self.postMessage.bind(self);
      let requestCounter = 0;
      const requestId = () => {
        requestCounter += 1;
        const bytes = new Uint8Array(12);
        crypto.getRandomValues(bytes);
        return "r" + requestCounter + "-" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      };
      const send = (message) => post({ ...message, channel: ${channel} });
      const envelope = (type, fields = {}) => send({
        envelope: { ...bridge, requestId: requestId(), type, ...fields },
      });
      const dataset = new Proxy(Object.create(null), {
        set(target, key, value) {
          if (typeof key !== 'string') return false;
          target[key] = String(value);
          send({ dataset: { key, value: target[key] } });
          return true;
        },
        deleteProperty(target, key) {
          if (typeof key !== 'string') return false;
          delete target[key];
          send({ dataset: { key } });
          return true;
        },
      });
      let failed = false;
      const reportError = () => {
        failed = true;
        envelope('customization.error');
      };
      self.addEventListener('error', reportError);
      self.addEventListener('unhandledrejection', reportError);
      self.suzubase = Object.freeze({
        setField(fieldId, value) { envelope('customization.field.set.request', { fieldId, value }); },
        submit() { envelope('customization.submit.request', { payload: {} }); },
      });
      self.addEventListener('message', ({ data }) => {
        if (!data || data.protocol !== bridge.protocol || data.appId !== bridge.appId || data.sessionId !== bridge.sessionId) return;
        self.dispatchEvent(new CustomEvent('suzubase', { detail: data }));
      });
      // Worker startup and user code run in the same task. A stuck task never reaches this checkpoint.
      queueMicrotask(() => { if (!failed) envelope('customization.ready'); });
      const document = Object.freeze({ body: Object.freeze({ dataset }) });
      Object.defineProperties(self, {
        document: { value: document },
        Worker: { value: undefined },
        SharedWorker: { value: undefined },
      });
      return { document, reportError };
    })();
    ${scripts.map(({ content = '' }) => `try {
${content}
} catch (_) { __reportError(); }`).join('\n')}
  `;
  const relay = `
    const bridge = ${bridge};
    const parentOrigin = ${JSON.stringify(window.location.origin)};
    const source = ${JSON.stringify(source).replace(/</g, '\\u003c')};
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    let worker;
    const reportError = () => parent.postMessage({ ...bridge, requestId: 'error', type: 'customization.error' }, '*');
    try {
      worker = new Worker(url);
    } catch (_) {
      reportError();
      URL.revokeObjectURL(url);
    }
    if (worker) {
      worker.addEventListener('error', reportError);
      worker.addEventListener('message', ({ data }) => {
        if (!data || data.channel !== ${channel}) return;
        if (data.dataset) {
          const { key, value } = data.dataset;
          // DOMStringMap can reject invalid attribute names.
          try {
            if (value === undefined) delete document.body.dataset[key];
            else document.body.dataset[key] = value;
          } catch (_) {}
          return;
        }
        const envelope = data.envelope;
        if (!envelope || envelope.protocol !== bridge.protocol || envelope.appId !== bridge.appId || envelope.sessionId !== bridge.sessionId) return;
        parent.postMessage(envelope, '*');
      });
      window.addEventListener('message', (message) => {
        if (message.origin !== parentOrigin || message.source !== parent) return;
        const envelope = message.data;
        if (!envelope || envelope.protocol !== bridge.protocol || envelope.appId !== bridge.appId || envelope.sessionId !== bridge.sessionId) return;
        worker.postMessage(envelope);
      });
      window.addEventListener('pagehide', () => { worker.terminate(); URL.revokeObjectURL(url); }, { once: true });
    }
  `;
  // Only the trusted relay runs in the frame. The blob worker inherits its CSP.
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; worker-src blob:; connect-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"></head><body><script>${relay}</script></body></html>`;
}

export function CustomizationRuntime({
  appId, session, event, payload, active = true, stylesEnabled = true, desktopSupported = true,
  onFieldSet, onSubmitRequest,
}: Props) {
  const { t } = useLanguage();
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
  const frameLoadTimer = useRef<number | undefined>(undefined);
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
      resourceFingerprint.current = undefined;
      return;
    }
    if (!SAFE_EVENTS.has(event) || typeof crypto.randomUUID !== 'function') {
      setFailed(true);
      setBusy(false);
      return;
    }
    let cancelled = false;
    let timedOut = false;
    const fail = () => {
      timedOut = true;
      resourceFingerprint.current = undefined;
      frameReadySessionId.current = undefined;
      if (frameLoadTimer.current !== undefined) window.clearTimeout(frameLoadTimer.current);
      setScopedStyles('');
      setFailed(true);
      setBusy(false);
      if (frame.current) frame.current.srcdoc = '';
    };
    const bootstrapTimeout = window.setTimeout(() => {
      if (!cancelled) fail();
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
          if (!response.ok) throw new Error(t('f1CustomizationResourceUnavailable'));
          return { ...resource, content: await response.text() };
        }));
        const css = stylesWithContent.map(({ content = '' }) => scopedCssText(content, appId, t)).join('\n');
        if (cancelled || timedOut || resourceFingerprint.current === undefined) return;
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
          if (!response.ok) throw new Error(t('f1CustomizationResourceUnavailable'));
          return { ...resource, content: await response.text() };
        }));
        if (cancelled || timedOut || resourceFingerprint.current === undefined) return;
        const srcdoc = customizationFrame(appId, currentSessionId, scriptsWithContent);
        window.clearTimeout(bootstrapTimeout);
        if (frameLoadTimer.current !== undefined) window.clearTimeout(frameLoadTimer.current);
        // Frame watchdog state machine. In some browser environments a
        // srcdoc navigation is delayed or lost entirely, so the 8-second
        // ready watchdog must not run from assignment: it starts only when
        // this assignment's load event proves the document committed (the
        // relay runs during parsing, before load). A navigation with no
        // attributed load within 6 seconds is reloaded exactly once; a
        // second silent window fails closed. A committed frame is never
        // reloaded, so a hung script keeps the original watchdog timing.
        let committed = false;
        let reloaded = false;
        const armReadyWatchdog = () => {
          if (frameTimeout.current !== undefined) window.clearTimeout(frameTimeout.current);
          frameTimeout.current = window.setTimeout(() => {
            if (!cancelled && frameReadySessionId.current !== currentSessionId) {
              fail();
            }
          }, 8000);
        };
        const armCommitWatch = () => {
          if (frameLoadTimer.current !== undefined) window.clearTimeout(frameLoadTimer.current);
          frameLoadTimer.current = window.setTimeout(() => {
            if (cancelled || timedOut || committed) return;
            if (frameReadySessionId.current === currentSessionId || !frame.current) return;
            if (!reloaded) {
              reloaded = true;
              assignDocument();
              return;
            }
            fail();
          }, 6000);
        };
        const assignDocument = () => {
          if (!frame.current) return;
          const element = frame.current;
          element.srcdoc = srcdoc;
          // Register for this navigation's load event in the next task: a
          // still-pending load event from the element's initial blank
          // document was queued before this assignment and must not be
          // mistaken for this document's commit.
          window.setTimeout(() => {
            if (cancelled || committed) return;
            element.addEventListener('load', () => {
              if (cancelled || committed) return;
              committed = true;
              if (frameLoadTimer.current !== undefined) window.clearTimeout(frameLoadTimer.current);
              armReadyWatchdog();
            }, { once: true });
          }, 0);
          armCommitWatch();
        };
        assignDocument();
      })
      .catch(() => {
        if (!cancelled) fail();
      })
      .finally(() => window.clearTimeout(bootstrapTimeout));
    return () => {
      cancelled = true;
      window.clearTimeout(bootstrapTimeout);
      if (frameTimeout.current !== undefined) window.clearTimeout(frameTimeout.current);
      if (frameLoadTimer.current !== undefined) window.clearTimeout(frameLoadTimer.current);
    };
  }, [active, appId, desktopSupported, identityKey, session.token]);

  useEffect(() => {
    if (!active || !desktopSupported) return;
    const currentSessionId = sessionId.current;
    const controller = new AbortController();
    let timer: number | undefined;
    let stopped = false;
    let pending = false;
    let nextPoll = performance.now() + POLL_INTERVAL_MS;
    function schedule() {
      window.clearTimeout(timer);
      if (stopped || pending || document.visibilityState !== 'visible') return;
      timer = window.setTimeout(poll, Math.max(0, nextPoll - performance.now()));
    }
    const stop = () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
      controller.abort();
    };
    const invalidate = () => {
      if (stopped || currentSessionId !== sessionId.current || resourceFingerprint.current === undefined) return;
      resourceFingerprint.current = undefined;
      frameReadySessionId.current = undefined;
      if (frameTimeout.current !== undefined) window.clearTimeout(frameTimeout.current);
      if (frame.current) frame.current.srcdoc = '';
      setScopedStyles('');
      setFailed(true);
      setBusy(false);
      stop();
    };
    function poll() {
      if (stopped || pending || document.visibilityState !== 'visible') return;
      if (performance.now() < nextPoll) {
        schedule();
        return;
      }
      if (resourceFingerprint.current === undefined) {
        stop();
        return;
      }
      nextPoll = performance.now() + POLL_INTERVAL_MS;
      pending = true;
      void api<Bootstrap>(`/apps/${appId}/customization/bootstrap?session=${encodeURIComponent(currentSessionId)}`, session.token, {
        cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS)]),
      }).then((bootstrap) => {
        const fingerprint = bootstrap.resources.map(({ id, version, sha256 }) =>
          `${id}:${version}:${sha256}`).join('|');
        if (bootstrap.appId !== appId || bootstrap.sessionId !== currentSessionId || fingerprint !== resourceFingerprint.current) {
          invalidate();
        }
      }).catch(invalidate).finally(() => {
        pending = false;
        schedule();
      });
    }
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return stop;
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
      if (resourceFingerprint.current === undefined || !frame.current || message.source !== frame.current.contentWindow) return;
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

  return <section aria-label={t('f1DesktopCustomization')} className="customization-runtime">
    {busy && active && desktopSupported && <p role="status">{t('f1CustomizationLoading')}</p>}
    {!desktopSupported && <p role="status">{t('f1CustomizationMobile')}</p>}
    {failed && <p role="alert">{t('f1CustomizationUnavailable')}</p>}
    <iframe
      ref={frame}
      title={t('f1CustomizationFrame')}
      sandbox="allow-scripts"
      style={{ display: 'none', width: 0, height: 0, border: 0 }}
    />
  </section>;
}
