/**
 * Stored examples of real backend output (public/samples), so the calculation pages show something true
 * without a running server: two coordinator runs, one offer plan and one compiled warehouse.
 * apiFetch asks here only after the API failed; the files are byte copies of what the backend returned.
 */
export const SAMPLE_RUN_A='f4aa287ae84a6f1760ac71a8f1dfdee846b05b0f95bb9101153d72fa5028e97b';
export const SAMPLE_RUN_B='6e17128dcd5fe01a371a398a0b5d33308c3d77d7c562ff3d403f76a3dbf113b3';
export const SAMPLE_PLAN='b2f00db31c6b4445fa42e1673d6097b4473a41f6d45c8987bf24278f53e42db4';
export const SAMPLE_WAREHOUSE='example-144x72';
const ROOTS:Record<string,string>={
 [`/api/v3/coordinator-runs/${SAMPLE_RUN_A}`]:'status',[`/api/v3/coordinator-runs/${SAMPLE_RUN_B}`]:'status',
 [`/api/v3/offer-plans/${SAMPLE_PLAN}`]:'result',
};
const WAREHOUSE:Record<string,string>={'':'list',[`/${SAMPLE_WAREHOUSE}`]:'spec',[`/${SAMPLE_WAREHOUSE}/compiled`]:'compiled',[`/${SAMPLE_WAREHOUSE}/versions`]:'versions'};

/** Static file that answers this API path, or null when the path is not one of the stored examples. */
export function samplePath(pathname:string):string|null{
 const wh='/api/v3/warehouses';
 if(pathname===wh||pathname.startsWith(wh+'/')){const f=WAREHOUSE[pathname.slice(wh.length)];return f?`/samples/warehouses/${f}.json`:null;}
 for(const [root,own] of Object.entries(ROOTS)){
  if(pathname!==root&&!pathname.startsWith(root+'/'))continue;
  const rest=pathname.slice(root.length+1)||own;
  return /^(status|manifest|checkpoint|result|files\/[0-9a-f]{64})$/.test(rest)?`/samples${root.slice('/api/v3'.length)}/${rest}.json`:null;
 }
 return null;
}
