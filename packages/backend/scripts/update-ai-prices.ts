/**
 * Regenerates src/modules/ai-prices/bundled-prices.json from models.dev.
 *
 *   pnpm --filter @logtide/backend exec tsx scripts/update-ai-prices.ts [api.json]
 *
 * Without a file the list is downloaded.
 */
import { readFileSync, writeFileSync } from 'fs';
import { packPrices } from '../src/modules/ai-prices/bundled.js';
import { PRICE_LIST_URL, reduceModelsDev } from '../src/modules/ai-prices/models-dev.js';

const NOTICE = `MIT License

Copyright (c) 2025 models.dev

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const file = process.argv[2];
const data: unknown = file ? JSON.parse(readFileSync(file, 'utf8')) : await (await fetch(PRICE_LIST_URL)).json();
const { prices: listed } = reduceModelsDev(data);
const out = new URL('../src/modules/ai-prices/bundled-prices.json', import.meta.url);
const packed = packPrices(listed, { source: PRICE_LIST_URL, notice: NOTICE, generatedAt: new Date().toISOString().slice(0, 10) });
writeFileSync(out, `${JSON.stringify(packed)}\n`);
console.log(`${listed.length} prices written`);
