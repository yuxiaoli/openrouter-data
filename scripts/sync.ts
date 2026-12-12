import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { collectSnapshot } from '../src/collector.js';
import { readLogicalArchiveFile } from '../src/archive-storage.js';

function option(name:string,fallback:string):string {
  const index=process.argv.indexOf(name);
  if(index===-1)return fallback;
  const value=process.argv[index+1];
  if(!value||value.startsWith('--'))throw new Error(`Missing ${name} value`);
  return value;
}

function modelIds(input:unknown):Set<string>|null {
  const data=(input as {data?:unknown})?.data;
  if(!Array.isArray(data)||data.some(row=>typeof row?.id!=='string'||!row.id))return null;
  const result=new Set<string>(data.map(row=>row.id));
  return result.size===data.length?result:null;
}
function safeRunId(value:unknown):value is string {
  return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{6}Z-[a-z0-9]+$/.test(value);
}
const started=new Date(),tick=process.hrtime.bigint();
const scan={
  source:'openrouter-data', count_scope:'all-modality model catalogue, unique model IDs',
  started_at:started.toISOString(), status:'failed', new_items:null as number|null, total_items:null as number|null,
  dataset_records:{} as Record<string,number|null>,
};
try {
  const output=resolve(option('--output','data'));
  let before:Set<string>|null=null;
  try {
    const index=JSON.parse(await readFile(resolve(output,'index.json'),'utf8'));
    const id=index.dataset_last_success?.models?.snapshot??index.last_success;
    if(safeRunId(id))before=modelIds(JSON.parse((await readLogicalArchiveFile(resolve(output,'runs',id,'models.json'))).toString('utf8')));
  } catch { /* No usable baseline: report the new count as unknown. */ }
  const concurrency=Number(option('--concurrency','4'));
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>6)throw new Error('--concurrency must be an integer from 1 to 6');
  const manifest=await collectSnapshot({output,concurrency,progress:console.log});
  scan.status=manifest.status;
  scan.dataset_records=Object.fromEntries(manifest.datasets.map(d=>[d.id,d.status==='ok'?d.record_count:null]));
  try {
    if(manifest.datasets.some(d=>d.id==='models'&&d.status==='ok')&&safeRunId(manifest.id)){
      const after=modelIds(JSON.parse((await readLogicalArchiveFile(resolve(output,'runs',manifest.id,'models.json'))).toString('utf8')));
      scan.total_items=after?.size??null;
      scan.new_items=before&&after?[...after].filter(id=>!before.has(id)).length:null;
    }
  } catch { /* A count failure does not change archive promotion behavior. */ }
  console.log(JSON.stringify({id:manifest.id,date:manifest.date,status:manifest.status,counts:manifest.counts,error_count:manifest.errors.length,errors:manifest.errors.slice(0,20),manifest_path:`runs/${manifest.id}/manifest.json`},null,2));
  if(process.env.GITHUB_STEP_SUMMARY) {
    const rows=manifest.datasets.map(dataset=>`| ${dataset.id} | ${dataset.status} | ${dataset.record_count} | ${dataset.status==='ok'?'fresh':dataset.fallback?'stale fallback':dataset.status==='unavailable'?'excluded':'unavailable'} | ${dataset.fallback?.snapshot??(dataset.status==='ok'?manifest.id:'—')} | ${dataset.fallback?.collected_at??dataset.collected_at} |`).join('\n');
    const errors=manifest.errors.slice(0,25).map(error=>`- ${error}`).join('\n');
    const more=manifest.errors.length>25?`\n\n${manifest.errors.length-25} additional errors are retained in the complete manifest.\n`:'';
    await appendFile(process.env.GITHUB_STEP_SUMMARY,`## OpenRouter synchronization: ${manifest.status}\n\nAttempt snapshot: \`${manifest.id}\`. Counts below describe this attempt; stale data remains in the referenced earlier snapshot. Full errors: \`runs/${manifest.id}/manifest.json\`.\n\n| Dataset | Attempt status | Attempt records | Served state | Data snapshot | Data collection time |\n|---|---|---:|---|---|---|\n${rows}\n\n${errors}${more}\n`);
  }
  if(process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,`snapshot_id=${manifest.id}\nsync_status=${manifest.status}\n`);
  if(manifest.status!=='success') {
    console.error(manifest.status==='partial'
      ?'Synchronization partially completed. Fresh datasets and failed attempts archived; stale dataset references retained. The last fully successful snapshot is unchanged.'
      :'Synchronization failed for all enabled public datasets. Failed attempts archived; latest usable and last fully successful snapshots retained.');
    process.exitCode=1;
  }
} catch(error) {
  console.error(`Synchronization could not complete: ${error instanceof Error?error.message:String(error)}`);
  process.exitCode=1;
} finally {
  const dir=resolve('logs');
  const target=resolve(dir,started.toISOString().replaceAll(':','').replaceAll('.','')+'-'+randomUUID()+'.json');
  const record={...scan,finished_at:new Date().toISOString(),duration_ms:Number((process.hrtime.bigint()-tick)/1000000n)};
  try {
    await mkdir(dir,{recursive:true});
    await writeFile(target+'.tmp',JSON.stringify(record,null,2)+'\n','utf8');
    await rename(target+'.tmp',target);
  } finally {
    await rm(target+'.tmp',{force:true});
  }
}
