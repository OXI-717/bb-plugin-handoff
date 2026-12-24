import {useEffect,useRef,useState} from 'react';
import {useRpc} from '@get-bb/plugin-sdk/app';
import type {rpcContract} from './server';
import {Button} from './components/ui/button';
import {Label} from './components/ui/label';
import {Textarea} from './components/ui/textarea';

type Server={serverId:string,projectId:string,label:string,available:boolean,targets:Array<{hostId:string,hostName:string,environmentId:string,path:string|null}>};
type Preview={snapshotId:string,sourceThreadId:string,sourceProjectId:string,title:string,eventCount:number,cutoff:number,bytes:number,attachments:Array<{name:string,path:string,mimeType:string,sizeBytes:number}>,unavailable:number,archiveFileCount?:number,packedBytes?:number};
type Model={model:string,displayName:string,isDefault:boolean,defaultReasoningEffort:string|null,supportedReasoningEfforts:Array<{reasoningEffort:string,description:string}>};
const selectClass='w-full rounded border bg-background p-2 text-sm';
export function RemoteHandoffPanel({threadId,upToSeq,onBack}:{threadId:string,upToSeq?:number,onBack:()=>void}){
 const rpc=useRpc<typeof rpcContract>(),lock=useRef(false);
 const [sourceServerId,setSourceServerId]=useState('');
 const [sourceThreadId,setSourceThreadId]=useState('');
 const [preparedSource,setPreparedSource]=useState<{threadId:string,source:{serverId:string,projectId:string}}|null>(null);
 const [servers,setServers]=useState<Server[]>([]),[serverId,setServerId]=useState(''),[environmentId,setEnvironmentId]=useState('');
 const [providers,setProviders]=useState<Array<{id:string,displayName:string,available:boolean}>>([]),[providerId,setProviderId]=useState('');
 const [models,setModels]=useState<Model[]>([]),[model,setModel]=useState(''),[effort,setEffort]=useState('');
 const [preview,setPreview]=useState<Preview|null>(null),[selected,setSelected]=useState<number[]>([]),[instructions,setInstructions]=useState('');
 const [error,setError]=useState(''),[stage,setStage]=useState('Loading remote servers…'),[pending,setPending]=useState(false),[attempted,setAttempted]=useState(false);
 const [watch,setWatch]=useState(false);
 const [previewError,setPreviewError]=useState(''),[preparing,setPreparing]=useState(true),[prepareAttempt,setPrepareAttempt]=useState(0);
 const [complete,setComplete]=useState<{projectId:string,threadId:string}|null>(null);
 const server=servers.find(s=>s.serverId===serverId),env=server?.targets.find(e=>e.environmentId===environmentId);
 const target=server&&env?{serverId:server.serverId,projectId:server.projectId,hostId:env.hostId,environmentId:env.environmentId}:null;
 useEffect(()=>{let live=true;rpc.call('remoteTargets',null).then(rows=>{if(live){setServers(rows);setStage(rows.length?'':'No writable federation connections are configured.');}}).catch(e=>{if(live){setError(String(e));setStage('Remote handoff requires the matching federation plugin version.');}});return()=>{live=false;};},[rpc]);
 useEffect(()=>{
  let live=true;setPreparing(true);setPreviewError('');setPreview(null);setSelected([]);setAttempted(false);setComplete(null);setWatch(false);lock.current=false;
  if(sourceServerId&&!preparedSource){setPreparing(false);return;}
  rpc.call('remotePrepare',preparedSource??{threadId,...(upToSeq?{upToSeq}:{})}).then(value=>{if(live)setPreview(value);}).catch(e=>{if(live)setPreviewError(String(e));}).finally(()=>{if(live)setPreparing(false);});
  return()=>{live=false;};
 },[rpc,threadId,upToSeq,prepareAttempt,sourceServerId,preparedSource]);
 useEffect(()=>{
  let live=true;setProviders([]);setModels([]);setProviderId('');setModel('');setEffort('');
  if(target)rpc.call('remoteOptions',target).then(value=>{if(live)setProviders(value.providers);}).catch(e=>{if(live)setError(String(e));});
  return()=>{live=false;};
 },[rpc,serverId,environmentId]);
 useEffect(()=>{
  let live=true;setModels([]);setModel('');setEffort('');
  if(target&&providerId)rpc.call('remoteOptions',{...target,providerId}).then(value=>{if(live){setModels(value.models);const first=value.models.find(m=>m.isDefault)??value.models[0];setModel(first?.model??'');setEffort(first?.defaultReasoningEffort??'');}}).catch(e=>{if(live)setError(String(e));});
  return()=>{live=false;};
 },[rpc,serverId,environmentId,providerId]);
 const activeModel=models.find(m=>m.model===model);
 const selectionProblem=preview?(selected.length>Math.min(14,15-(preview.archiveFileCount??1))?'The saved history leaves fewer attachment slots. Deselect some attachments.':selected.reduce((n,i)=>n+(preview.attachments[i]?.sizeBytes??0),0)+(preview.packedBytes??preview.bytes)+16384>16*1024*1024?'The saved history and selected attachments exceed the transfer size. Deselect some attachments.':''):'';
 type Status={state:string,phase:string,error:string|null,operation:{state:string,uploaded:number,projectId:string,threadId:string|null}|null};
 function showStatus(value:Status){
  const op=value.operation;
  setStage(`${value.phase}${op?` · ${op.uploaded} files uploaded`:''}`);
  setError(value.error??(value.state==='uncertain'?'The outcome is uncertain. The transfer was not repeated. Check its status before creating another.':''));
  if(op?.threadId){setComplete({projectId:op.projectId,threadId:op.threadId});setStage('Remote session created. Model completion has not been verified.');}
  return ['queued','starting'].includes(value.state);
 }
 useEffect(()=>{
  if(!watch||!preview)return;
  let live=true;let timer:ReturnType<typeof setTimeout>|undefined;
  async function poll(){
   try{
    const value=await rpc.call('remoteStatus',{snapshotId:preview!.snapshotId});
    if(!live)return;
    if(showStatus(value))timer=setTimeout(()=>void poll(),2000);
    else{setWatch(false);setPending(false);}
   }catch(e){if(live){setError(String(e));setStage('Status unavailable. Check transfer status; this does not resend.');setWatch(false);setPending(false);}}
  }
  void poll();return()=>{live=false;if(timer)clearTimeout(timer);};
 },[rpc,watch,preview?.snapshotId]);
 async function start(){
  if(!preview||!target||!providerId||!model||lock.current||attempted)return;
  lock.current=true;setPending(true);setAttempted(true);setError('');setStage('Accepting the selected transfer…');
  try{
   const value=await rpc.call('remoteStart',{...target,providerId,model,...(effort?{reasoningLevel:effort as 'medium'}:{}),snapshotId:preview.snapshotId,attachments:selected,instructions});
   setWatch(showStatus(value));
  }catch(e){setError(String(e));setStage('The transfer was not retried. Checking its saved status…');setWatch(true);}
 }
 async function status(){
  if(!preview)return;setError('');
  try{const value=await rpc.call('remoteStatus',{snapshotId:preview.snapshotId});const running=showStatus(value);setPending(running);setWatch(running);}
  catch(e){setError(String(e));}
 }
 return <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
  <Button variant="outline" onClick={onBack} disabled={pending}>Back to machines on this BB</Button>
  <h2 className="font-semibold">🌐 Hand off to a remote BB</h2>
  <p className="text-sm text-muted-foreground">Copies saved conversation events and the attachments you select. The working directory, credentials and native provider session stay on the source server. Remote machines are not enrolled here.</p>
  <label className="text-sm">Source server
   <select className={selectClass} value={sourceServerId} disabled={pending||attempted} onChange={e=>{setPreparedSource(null);setPreview(null);setSourceServerId(e.target.value);setServerId(e.target.value);setEnvironmentId('');}}>
    <option value="">This BB</option>{servers.map(s=><option key={s.serverId} value={s.serverId} disabled={!s.available}>{s.label}</option>)}
   </select>
  </label>
  {sourceServerId?<label className="text-sm">Source thread ID
   <input className={selectClass} value={sourceThreadId} disabled={pending||attempted} placeholder="thr_example" onChange={e=>{setPreparedSource(null);setPreview(null);setSourceThreadId(e.target.value);}}/>
   <span>Project: {servers.find(s=>s.serverId===sourceServerId)?.projectId}. The continuation stays on this server and project. Remote attachment bytes are not copied.</span>
  </label>:null}
  {sourceServerId?<Button disabled={pending||attempted||preparing||!!preparedSource||!/^thr_[a-z0-9]+$/.test(sourceThreadId)} onClick={()=>{
   const source=servers.find(s=>s.serverId===sourceServerId);
   if(source)setPreparedSource(current=>current??{threadId:sourceThreadId,source:{serverId:source.serverId,projectId:source.projectId}});
  }}>Prepare remote history</Button>:null}
  {preview?<p>Verified source: {sourceServerId||'This BB'} / {preview.sourceProjectId} / {preview.sourceThreadId}</p>:null}
  <fieldset disabled={pending||attempted} className="flex min-w-0 flex-col gap-3">
   <Label htmlFor="remote-server">Remote server / project</Label>
   <select id="remote-server" className={selectClass} value={serverId} onChange={e=>{setServerId(e.target.value);setEnvironmentId('');setError('');}}>
    <option value="">Choose a remote server</option>{servers.map(s=><option key={s.serverId} value={s.serverId} disabled={!s.available||!!sourceServerId&&s.serverId!==sourceServerId}>{s.label} — {s.projectId}{s.available?'':' (unavailable or read-only)'}</option>)}
   </select>
   <Label htmlFor="remote-environment">Remote machine / existing workspace</Label>
   <select id="remote-environment" className={selectClass} value={environmentId} onChange={e=>setEnvironmentId(e.target.value)}>
    <option value="">Choose a ready remote workspace</option>{server?.targets.map(t=><option key={t.environmentId} value={t.environmentId}>🌐 {server.label} / {t.hostName} — {t.path??t.environmentId}</option>)}
   </select>
   {server?.available&&!server.targets.length&&<p className="text-sm">This project has no ready environment on a connected remote machine. Create one on that server first.</p>}
   <Label htmlFor="remote-provider">Provider on the destination</Label>
   <select id="remote-provider" className={selectClass} value={providerId} onChange={e=>setProviderId(e.target.value)}><option value="">Choose a provider</option>{providers.map(p=><option key={p.id} value={p.id} disabled={!p.available}>{p.displayName}</option>)}</select>
   <Label htmlFor="remote-model">Model on the destination</Label>
   <select id="remote-model" className={selectClass} value={model} onChange={e=>{setModel(e.target.value);setEffort(models.find(m=>m.model===e.target.value)?.defaultReasoningEffort??'');}}><option value="">Choose a model</option>{models.map(m=><option key={m.model} value={m.model}>{m.displayName}</option>)}</select>
   {!!activeModel?.supportedReasoningEfforts.length&&<><Label htmlFor="remote-effort">Reasoning effort</Label><select id="remote-effort" className={selectClass} value={effort} onChange={e=>setEffort(e.target.value)}><option value="">Provider default</option>{activeModel.supportedReasoningEfforts.map(e=><option key={e.reasoningEffort} value={e.reasoningEffort}>{e.reasoningEffort}</option>)}</select></>}
   {preview&&<div className="rounded border p-3 text-sm">
    <p className="font-medium">Source: {preview.title}</p><p>{preview.eventCount} saved events · {Math.ceil(preview.bytes/1024)} KiB · through event {preview.cutoff}</p>
    <p>The recorded history may include private text and tool output. Clicking the button below copies this snapshot to the selected server.</p>
    <p className="mt-2">Attachments (none selected by default):</p>
    {preview.attachments.map((f,i)=><label className="my-1 flex gap-2" key={f.path}><input type="checkbox" checked={selected.includes(i)} onChange={e=>setSelected(current=>e.target.checked?[...current,i]:current.filter(n=>n!==i))}/><span>{f.name} · {Math.ceil(f.sizeBytes/1024)} KiB</span></label>)}
    {!!preview.unavailable&&<p>{preview.unavailable} unsupported references will remain text only. No local paths are read.</p>}
   </div>}
   <Label htmlFor="remote-instructions">Instructions for continuation</Label><Textarea id="remote-instructions" value={instructions} maxLength={8000} onChange={e=>setInstructions(e.target.value)}/>
  </fieldset>
  {target&&<p className="text-sm">Destination: {server!.label} → {target.projectId} → {env!.hostName}. Permissions and execution belong to that remote server.</p>}
  {preparing&&<p role="status">Preparing saved conversation history…</p>}
  {previewError&&<div role="alert" className="text-sm text-destructive"><p>Conversation history could not be prepared: {previewError}</p><Button variant="outline" onClick={()=>setPrepareAttempt(n=>n+1)}>Retry preparing history</Button></div>}
  {!preparing&&!preview&&!previewError&&<p role="status">Prepare the conversation history before starting a transfer.</p>}
  {selectionProblem&&<p role="alert" className="text-sm text-destructive">{selectionProblem}</p>}
  <Button onClick={()=>void start()} disabled={pending||attempted||!preview||!target||!providerId||!model||!!selectionProblem}>Copy selected context and start remote session</Button>
  {stage&&<p className="text-sm" role="status">{stage}</p>}{error&&<p className="text-sm text-destructive" role="alert">{error}</p>}
  {attempted&&<Button variant="outline" onClick={()=>void status()} disabled={pending}>Check transfer status (does not resend)</Button>}
  {/* The federation plugin opens remote projects and threads at this BB's own address. */}
  {complete&&<a className="underline" href={`/projects/${encodeURIComponent(complete.projectId)}/threads/${encodeURIComponent(complete.threadId)}`}>Open the remote session</a>}
 </div>;
}
