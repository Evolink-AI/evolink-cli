import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dispatch, validateCommand} from '../src/cli.mjs';
import {State} from '../src/state.mjs';
import {CliError} from '../src/errors.mjs';
import {commandHelp} from '../src/help.mjs';
import {Workflows} from '../src/workflow.mjs';

const q='aq_'+'1'.repeat(24), r='ar_'+'2'.repeat(24), next='aq_'+'3'.repeat(24);
const ad='https://files.evolink.ai/a.mp4', photo='https://files.evolink.ai/p.png';
test('Ad Refresh rules name the five commands available in this CLI',async()=>{
  const workflows=new Workflows({}, {});
  workflows.call=async(name,args)=>{
    assert.equal(name,'get_media_workflow');assert.equal(args.workflow,'ad-refresh');
    return {ok:true,text:'Ad Refresh'};
  };
  const rules=await workflows.rules('ad-refresh');
  const actions=['quote','generate','status','resume','result'];
  assert.deepEqual(Object.keys(rules.cli_commands),actions.map(action=>'ad_refresh_'+action));
  for(const action of actions) {
    const command=commandHelp(['ad-refresh',action]).command;
    assert(rules.cli_commands['ad_refresh_'+action].startsWith('evolink '+command+' '));
  }
});
test('CLI Ad Refresh quotes the whole batch and reuses confirmation across retries and restarts',async t=>{
  const home=await mkdtemp(join(tmpdir(),'refresh-cli-'));t.after(()=>rm(home,{recursive:true,force:true}));
  const state=new State(home), server=new URL('http://127.0.0.1:12345/mcp');
  let lost=true, paused=false, budget=false;const calls=[];
  const workflows={call:async(name,args)=>{
    calls.push({name,args});
    if(name==='ad_refresh_quote')return {quote_id:q,estimate_uc:164075,versions:args.versions,summary:'One estimate.'};
    if(name==='ad_refresh_generate'){
      if(lost)throw new CliError('connection_failed','no answer');
      return {run_id:r};
    }
    if(name==='ad_refresh_status')return {run_id:r,quote_id:q,status:paused?'paused':'queued',versions:2,
      error:paused?{code:budget?'budget_exceeded':'insufficient_balance'}:null,resume_until:'2026-12-04T03:00:00Z',
      ...(budget&&{new_quote:{quote_id:next,versions:2,estimate_uc:174075}})};
    if(name==='ad_refresh_result')return {run_id:r,versions:[{version:1,video_url:'https://example.invalid/1.mp4'}]};
    assert.equal(name,'ad_refresh_resume');return {run_id:r,status:'queued'};
  }};
  const run=(action,id,options={})=>{
    const positionals=['ad-refresh',action,...(id?[id]:[])];
    validateCommand(positionals,options);return dispatch(positionals,options,{server,state,workflows,ask:()=>false});
  };
  const options={ad,photo:[photo,photo],mode:'hook_and_end_card',versions:'2',language:'ja','end-card-line1':'New season'};
  await run('quote',null,options);
  assert.deepEqual(calls[0].args,{reference_url:ad,product_urls:[photo,photo],versions:2,mode:options.mode,language:'ja',end_card:{line1:'New season'}});
  await assert.rejects(run('generate',null,{quote:q,json:true}),{code:'confirmation_required'});
  assert.equal(calls.length,1);
  await assert.rejects(run('generate',null,{quote:q,confirm:true}),{code:'submission_unknown'});
  lost=false;const generated=await run('generate',null,{quote:q,confirm:true});
  assert.equal(generated.run_id,r);assert.equal(calls[1].args.confirmed_uc,164075);assert.equal(calls[2].args.request_id,calls[1].args.request_id);
  assert.equal((await run('status',r)).status,'queued');
  assert.equal((await run('result',r)).versions.length,1);
  paused=true;await run('resume',r);await run('resume',r);
  assert.equal(calls.at(-1).args.request_id,calls.at(-3).args.request_id);
  budget=true;await run('resume',r);assert.equal(calls.at(-1).name,'ad_refresh_status');
  await run('generate',null,{quote:next,confirm:true});
  assert.equal(calls.at(-1).args.confirmed_uc,174075);assert.notEqual(calls.at(-1).args.request_id,calls[1].args.request_id);
  for(const invalid of [{photo:[]},{photo:Array(4).fill(photo)},{versions:'0'},{mode:'hook_only'},{language:'it'},{'end-card-line1':'🎁'}])
    await assert.rejects(run('quote',null,{...options,...invalid}));
  for(const action of ['quote','generate','resume','status','result'])assert(commandHelp(['ad-refresh',action]));
});
test('CLI Ad Refresh end card text is optional: none sends no end_card, line 2 needs line 1, and text needs hook_and_end_card',async t=>{
  const home=await mkdtemp(join(tmpdir(),'refresh-card-'));t.after(()=>rm(home,{recursive:true,force:true}));
  const state=new State(home), server=new URL('http://127.0.0.1:12345/mcp');const calls=[];
  const workflows={call:async(name,args)=>{calls.push({name,args});return {quote_id:q,estimate_uc:164075,versions:args.versions,summary:'One estimate.'};}};
  const quote=async options=>{const positionals=['ad-refresh','quote'];validateCommand(positionals,options);return dispatch(positionals,options,{server,state,workflows,ask:()=>false});};
  const base={ad,photo:[photo],mode:'hook_and_end_card'};
  await quote(base);
  assert.equal(calls.length,1);assert.equal(calls[0].args.mode,'hook_and_end_card');assert(!Object.hasOwn(calls[0].args,'end_card'));
  await quote({...base,'end-card-line1':'Order by Dec 18','end-card-line2':'Arrives before Christmas'});
  assert.deepEqual(calls[1].args.end_card,{line1:'Order by Dec 18',line2:'Arrives before Christmas'});
  for(const invalid of [{'end-card-line2':'Arrives before Christmas'},{'end-card-line1':''},{'end-card-line1':'x'.repeat(161)},{'end-card-line1':'Sale 🎄'},
    {mode:'hook_only','end-card-line1':'Order by Dec 18'},{mode:'hook_only','end-card-line2':'Arrives before Christmas'}])
    await assert.rejects(quote({...base,...invalid}),{code:'invalid_end_card'});
  assert.equal(calls.length,2);
  await quote({...base,mode:'hook_only'});assert(!Object.hasOwn(calls[2].args,'end_card'));
  const help=JSON.stringify(commandHelp(['ad-refresh','quote']));
  assert.match(help,/Leave it out and we make the end card from your ad/);assert.doesNotMatch(help,/Required for a new end card/);
});

test('Ad Refresh result downloads the selected version once into a new MP4',async t=>{
  const {createServer}=await import('node:http');
  const {readFile}=await import('node:fs/promises');
  const home=await mkdtemp(join(tmpdir(),'refresh-mp4-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const bytes=Buffer.alloc(128);bytes.writeUInt32BE(24);bytes.write('ftypisom',4);
  const downloads=[];
  const host=createServer((req,res)=>{
    downloads.push({path:req.url,authorization:req.headers.authorization});
    res.writeHead(200,{'content-type':'video/mp4'});res.end(bytes);
  });
  await new Promise(resolve=>host.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>host.close(resolve)));
  const server=new URL('http://127.0.0.1:'+host.address().port+'/mcp');
  const billed = "If a hook video fails, it isn't charged. Steps that finished stay charged, including reading your ad.";
  let result = {failed_versions:[1,3],charged_uc:1100,pending_uc:0,
    text:`Version 1 couldn't be completed.\nVersion 3 couldn't be completed.\nCharged: 0.11 credits.\n${billed}`,versions:[{version:2,video_url:server.origin+'/v2.mp4'}]};
  const workflows={call:async()=>result};
  const options={output:join(home,'chosen.mp4'),index:'2'};
  const args=['ad-refresh','result',r];validateCommand(args,options);
  const fetchVersion=()=>dispatch(args,options,{server,workflows});
  const receipt=await fetchVersion();assert.equal(receipt.version,2);
  assert.match(receipt.text,/Downloaded V2 .*\nVersion 1 couldn't be completed.\nVersion 3 couldn't be completed./);
  assert.deepEqual(receipt.failed_versions,[1,3]);
  assert.equal(receipt.charged_uc,1100);
  assert.equal(receipt.text.split(billed).length,2);assert.equal(receipt.size_bytes,bytes.length);
  assert.deepEqual(await readFile(options.output),bytes);
  await assert.rejects(fetchVersion(),{code:'file_exists'});
  options.index='1';
  await assert.rejects(fetchVersion(),{code:'version_failed', message:/Version 1 couldn't be completed/});
  result={status:'failed',versions:[],error:{code:'generation_failed'},failed_versions:[1,2],
    text:"None of your 2 versions could be completed.\nError code: generation_failed"};
  await assert.rejects(fetchVersion(),{code:'generation_failed', message:/None of your 2 versions/});
  assert.deepEqual(downloads,[{path:'/v2.mp4',authorization:undefined}]);
  const clip=(version,stage) => ({version,failed_stage:stage,task_id:'task-example-'+version,
    video_url:server.origin+'/hook-'+version+'.mp4',expires_at:'2030-01-01T00:00:00Z'});
  const first=clip(1,'editing'), second=clip(2,'storage');
  const reason="We made its new hook, but couldn't finish editing it into your ad.";
  result={status:'failed',versions:[],error:{code:'processing_failed'},failed_versions:[1,2],hook_clips:[first,second],
    text:`None of your 2 versions could be completed.\nVersion 1 couldn't be completed.\n${reason} You can download the hook and add it to your ad yourself: ${first.video_url} (download by ${first.expires_at})`};
  const savedHook=await fetchVersion();
  assert.equal(savedHook.status,'failed');
  assert.deepEqual(savedHook.saved_files.map(x=>[x.kind,x.version]),[['hook',1]]);
  assert.equal(savedHook.path,join(home,`Ad-Refresh-${r}-v1-hook.mp4`));
  assert.deepEqual(await readFile(savedHook.path),bytes);
  assert.ok(savedHook.text.includes(reason));
  assert.ok(savedHook.text.includes(first.video_url+' (download by '+first.expires_at+')'));
  assert.ok(savedHook.text.includes('Saved the hook on its own: '+savedHook.path));
  result.hook_clips=[{...first,video_url:null,expires_at:null}];
  result.text='Search https://evolink.ai/dashboard/logs?utm_source=cli for task ID '+first.task_id;
  const taskOnly=await fetchVersion();
  assert.equal(taskOnly.text,result.text);
  assert.equal(taskOnly.ok,false);assert.equal(taskOnly.downloaded,false);assert.equal(taskOnly.hook_clips[0].task_id,first.task_id);
  assert.equal(downloads.length,2);
  delete options.index;
  options.output=join(home,'batch-v1.mp4');
  result={status:'completed',versions:[{version:1,video_url:server.origin+'/v1.mp4'}],failed_versions:[2,3],
    hook_clips:[second,{...clip(3,'storage'),video_url:null,expires_at:null}],text:"Version 2 couldn't be completed.\nVersion 3 couldn't be completed."};
  const batch=await fetchVersion();
  assert.deepEqual(batch.saved_files.map(x=>[x.kind,x.version]),[['video',1],['hook',2]]);
  assert.deepEqual(await readFile(batch.saved_files[1].path),bytes);
  options.output=join(home,'new-v1.mp4');
  const overlap=await fetchVersion();
  assert.equal(overlap.ok,false);assert.equal(overlap.saved_files[0].path,options.output);
  assert.equal(overlap.download_errors[0].code,'file_exists');
  assert.equal(downloads.filter(x=>x.path==='/hook-2.mp4').length,1);

});

test('CLI hook options keep original voice by default and forward exact quote inputs',async t=>{
  const home=await mkdtemp(join(tmpdir(),'refresh-options-')); t.after(()=>rm(home,{recursive:true,force:true}));
  const server=new URL('http://127.0.0.1:12345/mcp'), state=new State(home), args=['ad-refresh','quote'];
  const seen=[], workflows={call:async(name,body)=>{
    assert.equal(name,'ad_refresh_quote'); seen.push(body);
    return {quote_id:q,estimate_uc:1024,versions:body.versions,summary:'Test estimate.'};
  }};
  const quote=options=>{
    const flags={ad,photo:[photo],mode:'hook_only',...options}; validateCommand(args,flags);
    return dispatch(args,flags,{server,state,workflows});
  };
  await quote({});
  for(const field of ['language','hook_style','keep','resolution','prompt']) assert(!Object.hasOwn(seen[0],field));
  const styles=['gift-recipient','specific-problem','talking-hook','mechanism-first','observable-proof',
    'package-reveal','gift-handoff','product-cold-open','contrast-use','action-in-progress'];
  const prompt='🎥'.repeat(2000);
  let seed=20261204;
  for(const style of styles) for(const resolution of ['480p','720p','1080p']) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const from=seed%50/10;
    await quote({'hook-style':[style], resolution,'keep-from':String(from),'keep-to':'6.25',prompt:' '+prompt+' ',language:'id'});
    const body=seen.at(-1);
    assert.deepEqual(body.hook_style,[style]); assert.equal(body.resolution,resolution);
    assert.deepEqual(body.keep,{from,to:6.25}); assert.equal(body.prompt,prompt); assert.equal(body.language,'id');
  }
  await quote({versions:'3','hook-style':['talking-hook','gift-handoff']});
  assert.deepEqual(seen.at(-1).hook_style,['talking-hook','gift-handoff']);
  const before=seen.length;
  for(const invalid of [{'hook-style':['unknown']},{'hook-style':['talking-hook','gift-handoff']},{versions:'3','hook-style':['talking-hook','talking-hook']}, {language:'auto'}, {prompt:prompt+'x'}, {resolution:'360p'},
    {'keep-from':'0'}, {'keep-to':'7'}, {'keep-from':' ','keep-to':'3'}, {'keep-from':'-1','keep-to':'3'},
    {'keep-from':'7','keep-to':'7'}, {'keep-from':'nan','keep-to':'8'}, {'keep-from':'0','keep-to':'Infinity'}])
    await assert.rejects(quote(invalid),{code:'invalid_option'});
  assert.equal(seen.length,before);
});

test('CLI saves successful hooks by original version including when the edited video expired',async t=>{
  const {createServer}=await import('node:http');
  const home=await mkdtemp(join(tmpdir(),'success-hooks-')); t.after(()=>rm(home,{recursive:true,force:true}));
  const bytes=Buffer.alloc(160); bytes.writeUInt32BE(24); bytes.write('ftypisom',4);
  const paths=[];
  const host=createServer((req,res)=>{assert.equal(req.headers.authorization,undefined);paths.push(req.url);
    res.writeHead(200,{'content-type':'video/mp4'});res.end(bytes);});
  await new Promise(resolve=>host.listen(0,'127.0.0.1',resolve)); t.after(()=>new Promise(resolve=>host.close(resolve)));
  const server=new URL('http://127.0.0.1:'+host.address().port+'/mcp'),args=['ad-refresh','result',r];
  const rows=[1,2,3].map(n=>({version:n,video_url:n===3?null:server.origin+'/ad'+n+'.mp4',
    expires_at:'2030-02-04T01:00:00Z',hook_video_url:server.origin+'/hook'+n+'.mp4',hook_expires_at:'2030-02-05T02:30:00Z'}));
  const result={versions:rows,text:'Shown with both deadlines.'};
  const workflows={call:async()=>result};
  const get=options=>dispatch(args,options,{server,workflows});
  assert.deepEqual((await get({})).versions,rows);
  const rec=await get({index:'2',output:join(home,'version2.mp4')});
  assert.deepEqual(rec.saved_files.map(x=>[x.kind,x.version]),[['video',2],['hook',2]]);
  assert.equal(rec.versions[1].hook_expires_at,rows[1].hook_expires_at);
  assert.match(rec.text,/Saved the hook on its own:/);
  const expired=await get({index:'3',output:join(home,'expired.mp4')});
  assert.deepEqual(expired.saved_files.map(x=>[x.kind,x.version]),[['hook',3]]);
  assert.deepEqual(paths,['/ad2.mp4','/hook2.mp4','/hook3.mp4']);
  const all=await get({output:join(home,'batch.mp4')});
  assert.deepEqual(all.saved_files.map(x=>[x.kind,x.version]),[['video',1],['hook',1]]);
  assert.deepEqual(all.download_errors.map(x=>[x.kind,x.version,x.code]),[['hook',2,'file_exists'],['hook',3,'file_exists']]);
});

test('Ad Refresh downloads the finished ad and hook from the public origin in the result', async t => {
  const { default: dns } = await import('node:dns/promises');
  const { default: https } = await import('node:https');
  const { EventEmitter } = await import('node:events');
  const { Readable } = await import('node:stream');
  const { readFile } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'refresh-public-origin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const origin = 'https://campaign-downloads.example';
  const version = { version: 1, video_url: origin + '/ad.mp4', hook_video_url: origin + '/hook.mp4' };
  const bytes = Buffer.alloc(128);
  bytes.writeUInt32BE(24);
  bytes.write('ftypisom', 4);
  const requests = [];
  t.mock.method(dns, 'lookup', async hostname => {
    assert.equal(hostname, new URL(origin).hostname);
    return [{ address: '1.1.1.1', family: 4 }];
  });
  t.mock.method(https, 'request', (url, options, receive) => {
    requests.push(url.href);
    assert.equal(new Headers(options.headers).has('authorization'), false);
    const request = new EventEmitter();
    request.end = () => {
      const response = Readable.from([bytes]);
      response.statusCode = 200;
      response.rawHeaders = ['Content-Type', 'video/mp4'];
      receive(response);
    };
    return request;
  });
  const result = await dispatch(['ad-refresh', 'result', r], { index: '1', output: join(directory, 'ad.mp4') }, {
    server: new URL('https://mcp.evolink.ai/mcp'),
    workflows: { call: async () => ({ versions: [version], text: 'Ready.' }) },
  });
  assert.deepEqual(requests, [version.video_url, version.hook_video_url]);
  assert.deepEqual(result.saved_files.map(file => file.kind), ['video', 'hook']);
  for (const file of result.saved_files) assert.deepEqual(await readFile(file.path), bytes);
});
