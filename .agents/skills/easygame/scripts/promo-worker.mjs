import { parentPort, workerData } from 'node:worker_threads';
import { generate } from './promo.mjs';

const {project,registry,platforms,options,settings,config}=workerData;
try {
  parentPort.postMessage(await generate(project,registry,platforms,options,settings,config));
} catch (err) {
  parentPort.postMessage({ok:false,error:err.message,code:err.code});
}
