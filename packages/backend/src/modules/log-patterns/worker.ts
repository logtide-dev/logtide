// Groups one sample off the main thread (see run.ts).

import { parentPort, workerData } from 'node:worker_threads';
import { analyzePatterns } from './analyze.js';
import type { PatternsInput, PatternsOptions } from './types.js';

const { input, options } = workerData as { input: PatternsInput; options: PatternsOptions };
parentPort!.postMessage(analyzePatterns(input, options));
