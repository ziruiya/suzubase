import { useEffect, useState } from 'react';
import { api } from './api';

// B2-C X-S4: tenant branding on the login / shell surfaces. The public
// branding view needs no session (the login page has none); when the
// tenant uploaded nothing, every surface falls back to the product
// brand. The product brand itself (title, about/version) is never
// replaced -- only these tenant surfaces are.

export interface PublicBranding {
  tenantName: string;
  logoLinkUrl: string | null;
  logoUrl: string | null;
  backgroundUrl: string | null;
}

export function usePublicBranding(tenantId: string | undefined) {
  const [branding, setBranding] = useState<PublicBranding>();
  useEffect(() => {
    if (!tenantId) { setBranding(undefined); return; }
    let live = true;
    api<PublicBranding>('/public-branding/' + tenantId)
      .then((value) => { if (live) setBranding(value); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [tenantId]);
  return branding;
}

export function TenantBrand({ tenantId, onHome }: { tenantId?: string; onHome?: () => void }) {
  const branding = usePublicBranding(tenantId);
  if (branding?.logoUrl) {
    const image = <img className="brand-logo" src={'/api' + branding.logoUrl} alt={branding.tenantName} />;
    if (branding.logoLinkUrl) {
      return <a className="brand" href={branding.logoLinkUrl} target="_blank" rel="noreferrer">{image}</a>;
    }
    if (onHome) return <button className="brand" onClick={onHome}>{image}</button>;
    return <div className="brand">{image}</div>;
  }
  if (onHome) {
    return <button className="brand" onClick={onHome}><span aria-hidden="true">S</span> SuzuBase</button>;
  }
  return <div className="brand"><span aria-hidden="true">S</span> SuzuBase</div>;
}

// Display-only helper for pre-profile surfaces (the restricted
// password-change screen): the tenant id claim of the caller's own
// session token. Never used for any authorization decision.
export function tenantIdFromToken(token: string): string | undefined {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.tenantId === 'string' ? payload.tenantId : undefined;
  } catch { return undefined; }
}
