import { useEffect, useState } from 'react';
import { api, json, message, type Session } from './api';
import { useLanguage } from './i18n';

// N4 N1-17: the tenant feature-gate administration surface (Directory
// tab). Each registered feature shows its factory state, the tenant
// override and the effective state; an administrator can set the
// override to any of the three states or clear it back to the
// factory state. State changes never touch the feature's data.
type GateState = 'available' | 'deferred' | 'preview';

interface FeatureGateView {
  id: string;
  factoryState: GateState;
  overrideState: GateState | null;
  effectiveState: GateState;
  updatedBy: string | null;
  updatedAt: string | null;
}

export function FeatureGatesPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [features, setFeatures] = useState<FeatureGateView[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function refresh() {
    try {
      const view = await api<{ features: FeatureGateView[] }>('/tenant/feature-gates', token);
      setFeatures(view.features);
    } catch (cause) { setError(message(cause)); }
  }

  useEffect(() => { void refresh(); }, [token]);

  const stateLabel = (state: GateState) => t(state === 'available' ? 'n4StateAvailable'
    : state === 'deferred' ? 'n4StateDeferred' : 'n4StatePreview');

  async function save(feature: FeatureGateView, value: string) {
    setError(''); setNotice('');
    try {
      const next = await api<FeatureGateView>('/tenant/feature-gates/' + feature.id, token,
        json('PUT', { state: value === '' ? null : value }));
      setFeatures((current) => current.map((item) => (item.id === next.id ? next : item)));
      setNotice(t('n4FeatureGatesSaved'));
    } catch (cause) { setError(message(cause)); }
  }

  return <section className="stack">
    <h2>{t('n4TabFeatureGates')}</h2>
    <p className="muted">{t('n4FeatureGatesIntro')}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <table>
      <thead><tr>
        <th>{t('n4TabFeatureGates')}</th><th>{t('n4FactoryState')}</th>
        <th>{t('n4TenantSetting')}</th><th>{t('n4EffectiveState')}</th>
      </tr></thead>
      <tbody>{features.map((feature) => <tr key={feature.id}>
        <td><code>{feature.id}</code></td>
        <td>{stateLabel(feature.factoryState)}</td>
        <td><select aria-label={feature.id} value={feature.overrideState ?? ''}
          onChange={(event) => void save(feature, event.target.value)}>
          <option value="">{t('n4FollowFactory')}</option>
          <option value="available">{stateLabel('available')}</option>
          <option value="deferred">{stateLabel('deferred')}</option>
          <option value="preview">{stateLabel('preview')}</option>
        </select></td>
        <td>{stateLabel(feature.effectiveState)}</td>
      </tr>)}</tbody>
    </table>
  </section>;
}
