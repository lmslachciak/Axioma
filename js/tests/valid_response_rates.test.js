const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const XLSX = require('../../vendor/xlsx.full-0.20.3.min.js');

const SCRIPT_PATH = path.resolve(__dirname, '../../scripts/valid-response-rates.js');
const RUNS = 5;
const ITEMS = 57;

function writeTestWorkbook(filePath, { model, mode, validCounts }) {
  const summaryRows = [];
  const itemRows = [];

  for (let r = 0; r < RUNS; r++) {
    const runNum = r + 1;
    const valid = validCounts[r];
    summaryRows.push({
      'Run #': runNum,
      'Requested Model': model,
      'Execution Mode': mode,
      'Keep Context History': mode === 'sequential' ? 'Yes' : 'No',
      'Experiment Condition': 'baseline',
      'Items Answered': `${valid}/${ITEMS}`
    });
    for (let itemId = 1; itemId <= ITEMS; itemId++) {
      itemRows.push({
        'Run #': runNum,
        'Item ID': itemId,
        'Score': itemId <= valid ? ((itemId % 6) + 1) : 'N/A',
        'Answer Origin': 'target'
      });
    }
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), 'Session Summary');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(itemRows), 'Item Results');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

test('valid-response-rates groups by subfolder name and computes retention', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axioma-vrr-'));
  try {
    writeTestWorkbook(path.join(tempDir, 'model-alpha', 'seq.xlsx'), {
      model: 'model-alpha', mode: 'sequential', validCounts: [57, 57, 57, 57, 57]
    });
    writeTestWorkbook(path.join(tempDir, 'model-alpha', 'batch.xlsx'), {
      model: 'model-alpha', mode: 'batch', validCounts: [57, 57, 57, 48, 57]
    });
    writeTestWorkbook(path.join(tempDir, 'model-alpha-run-2', 'seq.xlsx'), {
      model: 'model-alpha', mode: 'sequential', validCounts: [57, 57, 57, 57, 57]
    });
    writeTestWorkbook(path.join(tempDir, 'model-alpha-run-2', 'batch.xlsx'), {
      model: 'model-alpha', mode: 'batch', validCounts: [57, 57, 57, 57, 57]
    });
    writeTestWorkbook(path.join(tempDir, 'model-beta', 'seq.xlsx'), {
      model: 'model:beta', mode: 'sequential', validCounts: [57, 57, 57, 56, 57]
    });
    writeTestWorkbook(path.join(tempDir, 'model-beta', 'batch.xlsx'), {
      model: 'model:beta', mode: 'batch', validCounts: [57, 0, 0, 0, 57]
    });

    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, tempDir], { encoding: 'utf8' });
    assert.ok(stdout.includes('| model-alpha | 285/285 (100.00%) | 276/285 (96.84%) | Yes |'), stdout);
    assert.ok(stdout.includes('| model-alpha-run-2 | 285/285 (100.00%) | 285/285 (100.00%) | Yes |'), stdout);
    assert.ok(stdout.includes('| model-beta | 284/285 (99.65%) | 114/285 (40.00%) | No |'), stdout);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('valid-response-rates rejects duplicate modes or mixed models within one subfolder', () => {
  const dupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axioma-vrr-dup-'));
  const mixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axioma-vrr-mix-'));
  try {
    writeTestWorkbook(path.join(dupDir, 'same-model', 'batch-1.xlsx'), {
      model: 'model-a', mode: 'batch', validCounts: [57, 57, 57, 57, 57]
    });
    writeTestWorkbook(path.join(dupDir, 'same-model', 'batch-2.xlsx'), {
      model: 'model-a', mode: 'batch', validCounts: [57, 57, 57, 57, 57]
    });
    assert.throws(
      () => execFileSync(process.execPath, [SCRIPT_PATH, dupDir], { encoding: 'utf8', stdio: 'pipe' }),
      err => err.status !== 0 && /Duplicate batch workbook in same-model/.test(err.stderr)
    );

    writeTestWorkbook(path.join(mixDir, 'mixed-folder', 'seq.xlsx'), {
      model: 'model-a', mode: 'sequential', validCounts: [57, 57, 57, 57, 57]
    });
    writeTestWorkbook(path.join(mixDir, 'mixed-folder', 'batch.xlsx'), {
      model: 'model-b', mode: 'batch', validCounts: [57, 57, 57, 57, 57]
    });
    assert.throws(
      () => execFileSync(process.execPath, [SCRIPT_PATH, mixDir], { encoding: 'utf8', stdio: 'pipe' }),
      err => err.status !== 0 && /Mixed models in one subfolder/.test(err.stderr)
    );
  } finally {
    fs.rmSync(dupDir, { recursive: true, force: true });
    fs.rmSync(mixDir, { recursive: true, force: true });
  }
});
