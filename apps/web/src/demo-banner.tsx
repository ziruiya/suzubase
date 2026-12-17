import { useState } from "react";
import { useLanguage } from "./i18n";
import { CONSULT_ENABLED } from "./landing";

/* B7 (R3 §2.9 / §3.7): the demo banner is the ONLY sample marker inside a
   sample-guest session -- the in-page watermark is abolished (§3.7), and
   print/export outputs keep their own footer mark instead (print.tsx).
   The banner is an amber bar fixed at the top of every demo page: short
   factual line, an expandable structured explanation of the operation
   limits (the restriction notes the old long banner carried are kept
   here, per D-23), and -- only while the consult section is enabled --
   the "formal use" link toward the landing consult block (rendered only
   when a navigation handler is supplied as well). The banner has
   no close control: it must never be dismissible (misidentification
   guard, §2.9). */
export function SampleBanner({ onFormalUse }: { onFormalUse?: () => void }) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  return <div className="sample-banner" role="note">
    <div className="sample-banner-main">
      <span className="sample-banner-text">{t("f1SampleBannerShort")}</span>
      <button type="button" className="sample-banner-toggle" aria-expanded={open}
        onClick={() => setOpen((value) => !value)}>{t("f1SampleLimitsToggle")}</button>
      {CONSULT_ENABLED && onFormalUse && <button type="button" className="sample-banner-formal" onClick={onFormalUse}>{t("f1SampleFormalLink")} →</button>}
    </div>
    {open && <ul className="sample-banner-limits">
      <li>{t("f1SampleLimitText")}</li>
      <li>{t("f1SampleLimitStructured")}</li>
      <li>{t("f1SampleLimitWorkflow")}</li>
      <li>{t("f1SampleLimitAdmin")}</li>
      <li>{t("f1SampleLimitReset")}</li>
      <li>{t("f1SampleLimitFiction")}</li>
    </ul>}
  </div>;
}
