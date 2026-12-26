export interface MarketingIntegrations { meta_pixel_id?: string; ga4_id?: string; gtm_id?: string; tiktok_pixel_id?: string }
export const integrationPatterns = {
  meta_pixel_id: /^\d{5,20}$/, ga4_id: /^G-[A-Z0-9]{6,20}$/i,
  gtm_id: /^GTM-[A-Z0-9]{4,20}$/i, tiktok_pixel_id: /^[A-Z0-9]{10,30}$/i,
} as const;
export function validIntegrationId(key: keyof MarketingIntegrations, value?: string) {
  return !value?.trim() || integrationPatterns[key].test(value.trim());
}
export function sanitizeIntegrations(v: any): MarketingIntegrations {
  const out: MarketingIntegrations = {};
  (Object.keys(integrationPatterns) as (keyof MarketingIntegrations)[]).forEach(k => {
    const id = String(v?.[k] || "").trim();
    if (id && integrationPatterns[k].test(id)) out[k] = k === "meta_pixel_id" ? id : id.toUpperCase();
  });
  return out;
}
const loaded = new Set<string>();
function script(src: string) { if (!loaded.has(src)) { loaded.add(src); const s=document.createElement("script"); s.async=true; s.src=src; document.head.appendChild(s); } }
export function initMarketing(raw: any) {
  const ids = sanitizeIntegrations(raw); const w = window as any;
  if (ids.gtm_id) { w.dataLayer=w.dataLayer||[]; w.dataLayer.push({"gtm.start":Date.now(),event:"gtm.js"}); script(`https://www.googletagmanager.com/gtm.js?id=${ids.gtm_id}`); }
  if (ids.ga4_id) { w.dataLayer=w.dataLayer||[]; w.gtag=w.gtag||function(){w.dataLayer.push(arguments)}; w.gtag("js",new Date()); w.gtag("config",ids.ga4_id); script(`https://www.googletagmanager.com/gtag/js?id=${ids.ga4_id}`); }
  if (ids.meta_pixel_id && !w.fbq) { const fbq:any=function(){fbq.callMethod?fbq.callMethod.apply(fbq,arguments):fbq.queue.push(arguments)}; fbq.queue=[]; fbq.loaded=true; fbq.version="2.0"; w.fbq=fbq; script("https://connect.facebook.net/en_US/fbevents.js"); fbq("init",ids.meta_pixel_id); }
  if (ids.tiktok_pixel_id && !w.ttq) { const ttq:any=w.ttq=w.ttq||[]; ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie"]; ttq.setAndDefer=(t:any,m:string)=>{t[m]=(...a:any[])=>{t.push([m,...a])}}; ttq.methods.forEach((m:string)=>ttq.setAndDefer(ttq,m)); ttq.load=(id:string)=>script(`https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=${id}&lib=ttq`); ttq.load(ids.tiktok_pixel_id); }
  return ids;
}
export function trackMarketing(raw:any,event:"pageview"|"lead"|"schedule") {
  const ids=initMarketing(raw); const w=window as any; const key=`${Object.values(ids).join("|")}:${event}:${location.pathname}`;
  if ((w.__zailomTracked ||= new Set()).has(key)) return; w.__zailomTracked.add(key);
  w.dataLayer?.push({event:event==="pageview"?"page_view":event==="lead"?"generate_lead":"schedule"});
  if (event==="pageview") { w.gtag?.("event","page_view"); w.fbq?.("track","PageView"); w.ttq?.page?.(); }
  else { const name=event==="lead"?"Lead":"Schedule"; w.gtag?.("event",event==="lead"?"generate_lead":"schedule"); w.fbq?.("track",name); w.ttq?.track?.(event==="lead"?"SubmitForm":"CompleteRegistration"); }
}
