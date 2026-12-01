import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
 deliveryMarker,deliveryRequired,deliveryTarget,marker,required,target,
 transformDeliveryFixture,transformRestartFixture,
} from './upstream-test-cleanup-overlay.mjs';
import {load} from './upstream-test-clock-loader.mjs';
const original=readFileSync(new URL(target),'utf8');
const delivered=readFileSync(new URL(deliveryTarget),'utf8');

function bodyOf(source,start){
 const begin=source.indexOf(start);
 assert.ok(begin>=0,'marker not found');
 return source.slice(begin,source.indexOf('\n})',begin));
}

test('the pinned fixtures already drain each runtime before removing its home, so the overlay is an identity check',()=>{
 assert.equal(transformRestartFixture(original),original);
 assert.equal(transformDeliveryFixture(delivered),delivered);
 const rounds=bodyOf(original,marker);
 for(const snippet of required)assert.ok(rounds.includes(snippet),'rounds cleanup wiring missing');
 const dedup=bodyOf(delivered,deliveryMarker);
 for(const snippet of deliveryRequired)assert.ok(dedup.includes(snippet),'dedup cleanup wiring missing');
});

function restartHook(source,order){
 const rounds=bodyOf(source,marker);
 const prefix=rounds.slice(rounds.indexOf('  const { call,'),rounds.indexOf('  const room ='));
 const registered=[];
 Function('start','t','rmSync',prefix)(
  ()=>({home:'synthetic-only',stop:async()=>{await new Promise(resolve=>{order.release=resolve});order.log.push('stop')}}),
  {after:fn=>registered.push(fn)},
  ()=>{assert.deepEqual(order.log,['stop']);order.log.push('remove')},
 );
 assert.equal(registered.length,1);
 return registered[0];
}

test('the pinned rounds hook awaits both disposers before any directory removal',async()=>{
 const order={log:[],release:undefined};
 const hook=restartHook(original,order);
 const pending=hook();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(typeof order.release,'function');
 assert.deepEqual(order.log,[]);
 order.release();
 await pending;
 assert.deepEqual(order.log,['stop','remove']);
});

async function deliveryHook(source,stop,remove){
 const start=source.indexOf('  const home =',source.indexOf(deliveryMarker));
 const tail='  host = await createRestartHost(t, home, new Map())\n';
 const end=source.indexOf(tail,start)+tail.length;
 const registered=[];
 const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor;
 const register=new AsyncFunction('t','mkdtempSync','join','tmpdir','rmSync','writeFileSync','baseSeed','createRestartHost',source.slice(start,end));
 await register({after:callback=>registered.push(callback)},()=>'/tmp/delivery',()=>'',()=>'',remove,()=>{},()=>({}),async()=>({stop}));
 assert.equal(registered.length,1);
 return registered[0];
}

test('the pinned dedup hook drains the runtime before its directory removal',async()=>{
 const order=[];
 let release;
 const hook=await deliveryHook(delivered,async()=>{await new Promise(resolve=>{release=resolve});order.push('stop')},(directory,options)=>{
  assert.equal(directory,'/tmp/delivery');
  assert.deepEqual(options,{recursive:true,force:true,maxRetries:5,retryDelay:20});
  order.push('remove');
 });
 const pending=hook();
 assert.equal(typeof release,'function');
 assert.deepEqual(order,[]);
 release();
 await pending;
 assert.deepEqual(order,['stop','remove']);
});

test('fixture drift fails closed and the loader leaves unrelated modules untouched',async()=>{
 assert.throws(()=>transformRestartFixture(original+'\n'),/fixture changed/);
 assert.throws(()=>transformRestartFixture(original.replace('assert.equal(new Set(seqs).size, seqs.length)','assert.equal(true, true)')),/fixture changed/);
 assert.throws(()=>transformDeliveryFixture(delivered+'\n'),/fixture changed/);
 assert.throws(()=>transformDeliveryFixture(delivered.replace("assert.equal(r2.deduplicated, true, 'duplicate dedupKey must be deduplicated in SQLite inbox')","assert.equal(true, true)")),/fixture changed/);
 assert.equal((await load(target,{},async()=>({format:'module',source:Buffer.from(original)}))).source,original);
 assert.equal((await load(deliveryTarget,{},async()=>({format:'module',source:Buffer.from(delivered)}))).source,delivered);
 const other={format:'module',source:'untouched'};
 assert.equal(await load('file:///production.js',{},async()=>other),other);
});
