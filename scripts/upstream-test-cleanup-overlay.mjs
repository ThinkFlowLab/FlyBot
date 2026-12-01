// Owned test-only lifecycle overlay, never imported by the production image.
// v0.4.3 upstream already awaits each runtime disposer before removing its
// temporary home, so this overlay is an identity check: it pins the exact
// fixture bytes and the drain-then-remove ordering and fails closed when either
// drifts. Nothing is rewritten, so every upstream assertion stays byte-exact.
import {createHash} from 'node:crypto';
export const target=new URL('../runtime/ds-bot-upstream/ds-bot/test/rounds.test.js',import.meta.url).href;
export const marker="test('a group whose state was not saved after its last line goes on numbering after the book', async (t) => {";
const expected='cd1bad125d770e00f92be91ea7761585c3a0523e4eec191ab169b06bf8e3a186';
export const required=[
 "  t.after(async () => {\n    await again?.stop({ keep: true })\n    await stop({ keep: true })\n    rmSync(home, { recursive: true, force: true, maxRetries: 5 })\n  })",
];
export const deliveryTarget=new URL('../runtime/ds-bot-upstream/ds-bot/test/delivery-dedup.test.js',import.meta.url).href;
export const deliveryMarker="test('concurrent duplicate receiveMessage and kickScheduler dispatch each work at most once', async (t) => {";
const deliveryHash='9f30406888611b76986eeb6bc5d33c8f013c665ba56a967d19f462de68ba6f90';
export const deliveryRequired=[
 "  let host\n  t.after(async () => {\n    await host?.stop()\n    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })\n  })",
];

function assertFixture(source,name,hash,marker,snippets){
 if(createHash('sha256').update(source).digest('hex')!==hash)throw Error('Upstream '+name+' fixture changed: independently review cleanup ordering');
 const begin=source.indexOf(marker);
 if(begin<0)throw Error('Missing exact '+name+' fixture');
 const block=source.slice(begin,source.indexOf('\n})',begin));
 for(const snippet of snippets){
  if(!block.includes(snippet))throw Error('Unexpected '+name+' cleanup wiring');
 }
 return source;
}

export function transformRestartFixture(source){
 return assertFixture(source,'rounds',expected,marker,required);
}

export function transformDeliveryFixture(source){
 return assertFixture(source,'delivery dedup',deliveryHash,deliveryMarker,deliveryRequired);
}
