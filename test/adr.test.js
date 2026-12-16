'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const adr = require('../lib/adr');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-adr-test-'));

describe('adr: 專案 ADR 唯讀掛載與 metis-platform 結構解析', () => {
  const repoDir = path.join(tmpRoot, 'metis-platform');
  const subWorkDir = path.join(repoDir, 'project', 'consumer_services');

  before(() => {
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(subWorkDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'docs', '03_architect_decision', 'confirmed'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'docs', '03_architect_decision', 'observing'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'custom_adr'), { recursive: true });

    fs.writeFileSync(
      path.join(repoDir, 'docs', '03_architect_decision', 'confirmed', 'metis_language_standards.md'),
      `# Language Standards\n\n> **TL;DR:** Golang is the default language for consumer services.\n> TypeScript is also supported.\n\n## Consumer services\nUse Go or TS.\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'docs', '03_architect_decision', 'observing', 'trace_id.md'),
      `# Trace ID Propagation\n\n> **TL;DR:** Self-generated UUID vs AWS X-Ray.\n\n## Option A\nGenerate UUID.\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'custom_adr', '001-use-sqlite.md'),
      `# Use SQLite\n\n**Status:** Accepted\n\nKeep deployment zero-dependency.\n`,
      'utf8'
    );
  });

  after(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('從子目錄應能自動往上找 .git 並偵測 docs/03_architect_decision', async () => {
    const res = await adr.listAdrs(subWorkDir);
    assert.equal(res.ok, true);
    assert.equal(res.repoName, 'metis-platform');
    assert.equal(res.adrs.length, 2);
    assert.equal(res.adrs[0].status, 'confirmed');
    assert.equal(res.adrs[0].title, 'Language Standards');
    assert.ok(res.adrs[0].tldr.includes('Golang is the default language'));
    assert.equal(res.adrs[1].status, 'observing');
  });

  it('getAdr 應回傳完整內容與精簡／路徑兩種貼入格式', () => {
    const item = adr.getAdr(subWorkDir, 'confirmed/metis_language_standards.md');
    assert.equal(item.title, 'Language Standards');
    assert.equal(item.status, 'confirmed');
    assert.ok(item.compactText.includes('TL;DR'));
    assert.ok(item.pathText.includes('docs/03_architect_decision/confirmed/metis_language_standards.md'));
  });

  it('支援每專案自訂 ADR 路徑覆寫並阻擋路徑穿越', async () => {
    const res = await adr.listAdrs(subWorkDir, { overrideDir: 'custom_adr' });
    assert.equal(res.ok, true);
    assert.equal(res.source, 'override');
    assert.equal(res.adrs.length, 1);
    assert.equal(res.adrs[0].status, 'confirmed');

    assert.throws(() => adr.getAdr(subWorkDir, '../outside.md'), { code: 400 });
  });

  it('Windows 上應能把 WSL Linux 路徑轉成 \\\\wsl.localhost\\<distro> UNC 路徑', () => {
    if (process.platform !== 'win32') return;
    assert.equal(
      adr.toFsPath('/home/dev/projects/metis-platform', 'metis-workspace'),
      '\\\\wsl.localhost\\metis-workspace\\home\\dev\\projects\\metis-platform'
    );
    assert.equal(
      adr.toFsPath('/mnt/c/Users/Bumble.Chuang/projects/metis-platform', 'metis-workspace'),
      'C:\\Users\\Bumble.Chuang\\projects\\metis-platform'
    );
  });

  it('listAdrs 快取：檔案內容變動後應重新解析標題', async () => {
    const file = path.join(repoDir, 'custom_adr', '002-cache.md');
    fs.writeFileSync(file, '# Old Title\n\nbody\n', 'utf8');
    let res = await adr.listAdrs(subWorkDir, { overrideDir: 'custom_adr' });
    assert.ok(res.adrs.some(a => a.title === 'Old Title'));
    fs.writeFileSync(file, '# New Longer Title\n\nbody\n', 'utf8');
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file, t, t);
    res = await adr.listAdrs(subWorkDir, { overrideDir: 'custom_adr' });
    assert.ok(res.adrs.some(a => a.title === 'New Longer Title'));
    assert.ok(!res.adrs.some(a => a.title === 'Old Title'));
    fs.rmSync(file);
  });
});
