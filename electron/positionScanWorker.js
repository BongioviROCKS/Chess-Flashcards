import { parentPort, workerData } from 'node:worker_threads';
import { scanAccountPositions } from './positionScan.js';

try {
  const { databasePath, options } = workerData;
  const result = await scanAccountPositions(databasePath, options, message => {
    parentPort.postMessage({ type: 'progress', message });
  });
  parentPort.postMessage({ type: 'result', result });
} catch (error) {
  parentPort.postMessage({ type: 'result', result: { ok: false, message: error.message || 'Position scan failed.' } });
}
