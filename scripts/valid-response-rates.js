#!/usr/bin/env node
'use strict';

// Read-only analysis of the five-run, 57-item pilot exports.
// Uses the bundled SheetJS library; no npm install is required.
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('../vendor/xlsx.full-0.20.3.min.js');

const RUNS = 5;
const ITEMS = 57;
const THRESHOLD = 0.9;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function readWorkbook(file) {
  const workbook = XLSX.read(fs.readFileSync(file), { type: 'buffer' });
  for (const name of ['Session Summary', 'Item Results']) {
    check(workbook.Sheets[name], `Missing sheet: ${name}`);
  }
  const runs = XLSX.utils.sheet_to_json(workbook.Sheets['Session Summary']);
  const items = XLSX.utils.sheet_to_json(workbook.Sheets['Item Results']);
  check(runs.length === RUNS, `Expected ${RUNS} runs, found ${runs.length}`);

  const model = runs[0]['Requested Model'];
  const mode = runs[0]['Execution Mode'];
  check(typeof model === 'string' && model.length > 0, 'Missing requested model');
  check(['sequential', 'batch'].includes(mode), `Unsupported mode: ${mode}`);

  const runCounts = new Map();
  for (const run of runs) {
    const id = run['Run #'];
    check(Number.isInteger(id) && !runCounts.has(id), 'Missing or duplicate run number');
    check(run['Requested Model'] === model && run['Execution Mode'] === mode,
      'Mixed models or modes in one workbook');
    check(mode !== 'sequential' || run['Keep Context History'] === 'Yes',
      'Sequential run does not have conversation history enabled');
    check(!run['Experiment Condition'] || run['Experiment Condition'] === 'baseline',
      'Expected baseline runs without history interventions');
    const answered = /^(\d+)\/(\d+)$/.exec(String(run['Items Answered']));
    check(answered && Number(answered[2]) === ITEMS,
      `Run ${id}: expected ${ITEMS} questionnaire items`);
    runCounts.set(id, { seen: new Set(), valid: 0, summaryValid: Number(answered[1]) });
  }

  for (const item of items) {
    const run = runCounts.get(item['Run #']);
    const id = item['Item ID'];
    check(run, 'Item references an unknown run');
    check(Number.isInteger(id) && id >= 1 && id <= ITEMS && !run.seen.has(id),
      `Run ${item['Run #']}: invalid or duplicate item ID ${id}`);
    check(!item['Answer Origin'] || item['Answer Origin'] === 'target',
      'Found a supplied answer instead of a target model response');
    run.seen.add(id);
    // Use persisted scores, without reparsing raw text or imputing missing ratings.
    if (Number.isInteger(item.Score) && item.Score >= 1 && item.Score <= 6) {
      run.valid++;
    }
  }

  let valid = 0;
  for (const [id, run] of runCounts) {
    check(run.seen.size === ITEMS, `Run ${id}: expected ${ITEMS} item rows`);
    check(run.valid === run.summaryValid,
      `Run ${id}: valid score count disagrees with Session Summary`);
    valid += run.valid;
  }
  return { model, mode, valid, total: RUNS * ITEMS };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: node scripts/valid-response-rates.js [results-directory]');
    console.log('Default: results2 in the repository. Reads .xlsx files in model subdirectories.');
    return;
  }
  check(args.length <= 1, 'Expected at most one results-directory argument');
  const root = args.length ? path.resolve(args[0]) : path.resolve(__dirname, '../results2');
  const groups = new Map();
  const directories = fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  for (const directory of directories) {
    const folder = path.join(root, directory.name);
    const files = fs.readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.xlsx$/i.test(entry.name) && !entry.name.startsWith('~$'));
    for (const entry of files) {
      const file = path.join(folder, entry.name);
      try {
        const result = readWorkbook(file);
        if (!groups.has(directory.name)) groups.set(directory.name, {});
        const modes = groups.get(directory.name);
        check(!modes.model || modes.model === result.model, 'Mixed models in one subfolder');
        check(!modes[result.mode], `Duplicate ${result.mode} workbook in ${directory.name}`);
        modes.model = result.model;
        modes[result.mode] = result;
      } catch (error) {
        throw new Error(`${file}: ${error.message}`);
      }
    }
  }
  check(groups.size > 0, `No workbooks found in model subdirectories of ${root}`);
  const modelCounts = new Map();
  for (const modes of groups.values()) {
    modelCounts.set(modes.model, (modelCounts.get(modes.model) || 0) + 1);
  }
  const rows = [];
  const format = result => `${result.valid}/${result.total} (${(100 * result.valid / result.total).toFixed(2)}%)`;
  for (const [subfolder, modes] of groups) {
    check(modes.sequential && modes.batch, `Missing sequential or batch workbook in ${subfolder}`);
    const normalizedModel = modes.model.replace(/:/g, '-');
    const label = modelCounts.get(modes.model) === 1
      ? normalizedModel
      : (subfolder.toLowerCase().includes(normalizedModel.toLowerCase()) ? subfolder : `${normalizedModel} (${subfolder})`);
    const retained = [modes.sequential, modes.batch]
      .every(result => result.valid / result.total >= THRESHOLD);
    rows.push(`| ${label} | ${format(modes.sequential)} | ${format(modes.batch)} | ${retained ? 'Yes' : 'No'} |`);
  }
  console.log(`Source: ${root}`);
  console.log(`Valid = persisted integer Score from 1 to 6; denominator = ${RUNS} runs x ${ITEMS} items per mode.`);
  console.log('Retention uses unrounded rates of at least 90% in each mode.\n');
  console.log('| Model | Sequential with history | Batch | Retained |');
  console.log('|---|---:|---:|:---:|');
  console.log(rows.join('\n'));
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
