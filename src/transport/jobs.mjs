import { Fault, check, id, readJson, writeJson } from '../core/files.mjs';

export function report(job,phase,details={}){
  job.phase=phase;job.role=details.role??null;job.step=details.step??null;job.updatedAt=Date.now();
}

export function jobStatus(job){
  const now=job.finished??Date.now();
  return {id:job.id,tool:job.kind,phase:job.phase,pending:job.pending,result:job.result,finished:job.finished!==null,
    role:job.role,step:job.step,elapsedMs:now-job.startedAt,activityAgeMs:now-job.updatedAt};
}

// Receipts prevent replay after a restart. The tool record/chat remains the
// source of the successful result; receipts need only save the outcome.
export function jobReceipts(world,sid){
  const root=`sessions/${sid}/requests/`;
  const latest=world.file(root+'latest.json');
  function location(jobId){
    check(id(jobId),'BAD_REQUEST','Invalid request ID.');
    return world.file(root+'job-'+jobId+'.json');
  }
  return {
    async read(jobId){
      if(jobId!==null)return readJson(location(jobId),null);
      const found=await readJson(latest,null);
      return found?readJson(location(found.id),null):null;
    },
    async accept(job){
      await writeJson(location(job.id),{id:job.id,tool:job.kind,signature:job.signature,startedAt:job.startedAt});
      await writeJson(latest,{id:job.id});
    },
    async finish(job){
      await writeJson(location(job.id),{id:job.id,tool:job.kind,signature:job.signature,startedAt:job.startedAt,
        phase:job.phase,finished:job.finished,...(job.result?.error?{error:job.result}:{})});
    },
  };
}

export function receiptStatus(receipt){
  if(!receipt)return null;
  const finished=Boolean(receipt.finished),phase=finished?receipt.phase:'unavailable';
  return {id:receipt.id,tool:receipt.tool,phase,finished,pending:null,role:null,step:null,result:receipt.error??null,
    ...(finished?{elapsedMs:receipt.finished-receipt.startedAt}:{})};
}

export function checkReplay(job,signature){
  if(job&&job.signature!==signature)throw new Fault('REQUEST_CONFLICT','That request ID belongs to a different action.',409);
}
