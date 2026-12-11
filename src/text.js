const path = require('node:path');
const { Worker } = require('node:worker_threads');

/** Isolate caller-supplied regular expressions from the HTTP event loop. */
function processText(data, { timeoutMs = 2000, signal = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'text-worker.js'), {
      workerData: data,
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let done = false;
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate();
      if (error) reject(error);
      else resolve(result);
    }
    function abort() { finish(new Error('File operation cancelled'), undefined); }
    const timer = setTimeout(() => finish(new Error('Text operation timed out'), undefined), timeoutMs);
    worker.once('message', message => finish(message.error ? new Error(message.error) : null, message.result));
    worker.once('error', error => finish(error, undefined));
    worker.once('exit', code => finish(new Error('Text worker exited before returning a result (code ' + code + ')'), undefined));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

module.exports = { processText };
