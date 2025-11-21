import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';

// 简单FNV-1a 64位哈希（以十六进制字符串返回）
function fnv1a64(str: string): string {
  let h = BigInt('0xcbf29ce484222325');
  const prime = BigInt('0x100000001b3');
  for (let i = 0; i < str.length; i++) {
    h ^= BigInt(str.charCodeAt(i));
    h = (h * prime) & BigInt('0xFFFFFFFFFFFFFFFF');
  }
  let hex = h.toString(16);
  if (hex.length < 16) hex = '0'.repeat(16 - hex.length) + hex;
  return hex;
}

function ensureDir(p: string) {
  try { fs.mkdirSync(p, { recursive: true }); } catch {}
}

function nowIso() {
  return new Date().toISOString();
}

// 归因类型
 type Origin = 'ai_inline' | 'ai_completion' | 'ai_tool' | 'paste' | 'snippet' | 'manual' | 'unknown';

interface InsertEvent {
  ts: string;
  file: string; // 绝对路径hash或相对路径（严格模式下仅哈希）
  origin: Origin;
  lines: number;
  lineHashes: string[]; // 逐行哈希（严格模式只存哈希）
}

interface Totals {
  lines_added: number;
  lines_ai: number;
  by_origin: Record<string, number>;
  by_file: Record<string, { added: number; ai: number }>; // 相对路径或hash
}

let lastCommand: { id: string; at: number } | null = null;
let statusBar: vscode.StatusBarItem;
let sessionEvents: InsertEvent[] = [];
let totals: Totals = { lines_added: 0, lines_ai: 0, by_origin: {}, by_file: {} };

function inc(map: Record<string, number>, key: string, delta = 1) { map[key] = (map[key] ?? 0) + delta; }

function classifyByCommand(cmd: string | undefined): Origin {
  if (!cmd) return 'unknown';
  const aiAccept = new Set<string>([
    'github.copilot.inlineSuggest.accept',
    'github.copilot.editor.acceptSuggestion',
    'github.copilot.acceptSuggestion',
    'aws.codeWhisperer.acceptSuggestion',
    'codeium.acceptCompletion',
    'tabnine.acceptCompletion',
    'editor.action.inlineSuggest.commit',
    'acceptSelectedSuggestion',
  ]);
  if (aiAccept.has(cmd)) return 'ai_inline';

  const paste = new Set<string>(['editor.action.clipboardPasteAction']);
  if (paste.has(cmd)) return 'paste';

  const snippet = new Set<string>(['editor.action.insertSnippet']);
  if (snippet.has(cmd)) return 'snippet';

  // 其他AI工具命令，可归为ai_tool
  if (cmd.startsWith('github.copilot.')) return 'ai_tool';
  if (cmd.startsWith('codeium.') || cmd.startsWith('tabnine.') || cmd.startsWith('aws.codeWhisperer.')) return 'ai_tool';

  return 'unknown';
}

function withinWindow(msWindow: number, t: number, now: number) {
  return Math.abs(now - t) <= msWindow;
}

function updateStatusBar() {
  const pct = totals.lines_added > 0 ? Math.round((totals.lines_ai / totals.lines_added) * 100) : 0;
  statusBar.text = `GenLines AI ${pct}% (${totals.lines_ai}/${totals.lines_added})`;
  statusBar.tooltip = '本会话AI行比例';
  statusBar.show();
}

function relPath(workspaceFolder: vscode.WorkspaceFolder | undefined, abs: string): string {
  if (!workspaceFolder) return abs;
  const r = path.relative(workspaceFolder.uri.fsPath, abs);
  return r.startsWith('..') ? abs : r;
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('genlines');
  return {
    privacyLevel: cfg.get<'strict' | 'standard'>('privacyLevel', 'strict'),
    acceptWindowMs: cfg.get<number>('acceptWindowMs', 400),
    storePath: cfg.get<string>('storePath', '.genlines/db'),
    reportPath: cfg.get<string>('reportPath', '.genlines/reports'),
    aiEditThreshold: cfg.get<number>('aiEditThreshold', 0.5),
  };
}

function writeJSON(p: string, data: any) {
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
}

function appendJSONL(p: string, data: any) {
  ensureDir(path.dirname(p));
  fs.appendFileSync(p, JSON.stringify(data) + '\n', 'utf8');
}

function loadAiLineHashes(storeDir: string): Set<string> {
  const set = new Set<string>();
  try {
    const files = fs.readdirSync(storeDir).filter(f => f.startsWith('events-') && f.endsWith('.jsonl'));
    files.sort().reverse().slice(0, 30).forEach(f => {
      const p = path.join(storeDir, f);
      const content = fs.readFileSync(p, 'utf8');
      const lines = content.split(/\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          const origin = obj.origin as Origin;
          if (origin === 'ai_inline' || origin === "ai_completion" || origin === 'ai_tool') {
            const arr: string[] = obj.lineHashes || [];
            for (const h of arr) set.add(h);
          }
        } catch {}
      }
    });
  } catch {}
  return set;
}

function loadAiOriginMap(storeDir: string): Map<string, Origin> {
  const map = new Map<string, Origin>();
  try {
    const files = fs.readdirSync(storeDir).filter(f => f.startsWith('events-') && f.endsWith('.jsonl'));
    files.sort().reverse().slice(0, 30).forEach(f => {
      const p = path.join(storeDir, f);
      const content = fs.readFileSync(p, 'utf8');
      const lines = content.split(/\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          const origin = obj.origin as Origin;
          if (origin === 'ai_inline' || origin === 'ai_completion' || origin === 'ai_tool') {
            const arr: string[] = obj.lineHashes || [];
            for (const h of arr) if (!map.has(h)) map.set(h, origin);
          }
        } catch {}
      }
    });
  } catch {}
  return map;
}

function getGitShas(cwd: string): { head: string; parent: string } | null {
  try {
    const head = execSync('git rev-parse HEAD', { cwd, encoding: 'utf8' }).trim();
    const parent = execSync('git rev-parse HEAD^', { cwd, encoding: 'utf8' }).trim();
    return { head, parent };
  } catch {
    return null;
  }
}

function computeAddedFromDiff(cwd: string, parent: string, head: string) {
  const diff = execSync(`git diff --unified=0 ${parent} ${head}`, { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  const addedByFile: Record<string, string[]> = {};
  let curFile: string | null = null;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      // format: +++ b/path or +++ /dev/null
      const m = line.match(/^\+\+\+\s+b\/(.*)$/);
      curFile = m ? m[1] : null;
      continue;
    }
    if (line.startsWith('diff --git')) { curFile = null; continue; }
    if (line.startsWith('@@')) { continue; }
    if (line.startsWith('Binary files ')) { curFile = null; continue; }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (!curFile) continue;
      const content = line.slice(1);
      if (!addedByFile[curFile]) addedByFile[curFile] = [];
      // 空行也计入
      addedByFile[curFile].push(content);
    }
  }
  return addedByFile;
}

// 详细diff：按文件与hunk输出删除/新增行，便于行级配对
function computeDetailedDiff(cwd: string, parent: string, head: string) {
  const diff = execSync(`git diff --unified=0 ${parent} ${head}`, { cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  type Hunk = { oldStart: number; oldCount: number; newStart: number; newCount: number; removed: string[]; added: string[] };
  const byFile: Record<string, Hunk[]> = {};
  let curFile: string | null = null;
  let curHunk: Hunk | null = null;
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith('diff --git')) { curFile = null; curHunk = null; continue; }
    if (raw.startsWith('index ')) continue;
    if (raw.startsWith('--- ')) continue;
    if (raw.startsWith('+++ ')) { const m = raw.match(/^\+\+\+\s+b\/(.*)$/); curFile = m ? m[1] : null; continue; }
    const mH = raw.match(/^@@\s+-(\d+),(\d+)\s+\+(\d+),(\d+)\s+@@/);
    if (mH) {
      curHunk = { oldStart: parseInt(mH[1]), oldCount: parseInt(mH[2]), newStart: parseInt(mH[3]), newCount: parseInt(mH[4]), removed: [], added: [] };
      if (curFile) {
        if (!byFile[curFile]) byFile[curFile] = [];
        byFile[curFile].push(curHunk);
      }
      continue;
    }
    if (!curFile || !curHunk) continue;
    if (raw.startsWith('Binary files ')) { curFile = null; curHunk = null; continue; }
    if (raw.startsWith('+') && !raw.startsWith('+++')) curHunk.added.push(raw.slice(1));
    else if (raw.startsWith('-') && !raw.startsWith('---')) curHunk.removed.push(raw.slice(1));
  }
  return byFile;
}

function levenshteinRatio(a: string, b: string): number {
  if (a === b) return 0;
  const la = a.length, lb = b.length;
  if (la === 0) return lb === 0 ? 0 : 1;
  if (lb === 0) return la === 0 ? 0 : 1;
  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;
  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  const dist = dp[la][lb];
  const norm = Math.max(la, lb);
  return norm === 0 ? 0 : dist / norm;
}

function buildLineIndexForCommit(cwd: string, privacy: 'strict'|'standard', threshold: number, wsFolder?: vscode.WorkspaceFolder) {
  const shas = getGitShas(cwd);
  if (!shas) throw new Error('无法解析 git 提交');
  const { head, parent } = shas;
  const detailed = computeDetailedDiff(cwd, parent, head);
  const cfg = getConfig();
  const storeDir = wsFolder ? path.join(wsFolder.uri.fsPath, cfg.storePath) : cfg.storePath;
  const aiMap = loadAiOriginMap(storeDir);

  const files: any[] = [];
  for (const [file, hunks] of Object.entries(detailed)) {
    const display = privacy === 'strict' ? fnv1a64(file) : file;
    const outHunks: any[] = [];
    for (const h of hunks) {
      const lines: any[] = [];
      const maxN = Math.max(h.added.length, h.removed.length);
      for (let i = 0; i < maxN; i++) {
        const prev = i < h.removed.length ? h.removed[i] : null;
        const curr = i < h.added.length ? h.added[i] : null;
        if (curr == null) {
          // 删除行：不记录到当前行索引
          continue;
        }
        const prevHash = prev != null ? fnv1a64(prev) : null;
        const currHash = fnv1a64(curr);
        const statusPrev = prevHash && aiMap.has(prevHash) ? 'AI' : (prev ? 'manual' : null);
        let original_origin: Origin | 'manual' | 'unknown' = 'manual';
        if (aiMap.has(currHash)) original_origin = aiMap.get(currHash)!;
        else if (statusPrev === 'AI') original_origin = 'ai_inline'; // 继承AI来源（保守）

        const edit_ratio = prev ? levenshteinRatio(prev, curr) : 0;
        let status_current: 'AI' | 'manual' = 'manual';
        if (prev) {
          if (statusPrev === 'AI' && edit_ratio <= threshold) status_current = 'AI';
          else status_current = 'manual';
        } else {
          // 新增行：看 curr 是否来自AI
          status_current = aiMap.has(currHash) ? 'AI' : 'manual';
        }

        lines.push({ prev_hash: prevHash, curr_hash: currHash, original_origin, status_prev: statusPrev, edit_ratio, status_current });
      }
      if (lines.length) outHunks.push({ start: h.newStart, count: h.newCount, lines });
    }
    if (outHunks.length) files.push({ path: display, hunks: outHunks });
  }

  return {
    version: 1,
    commit: head,
    parent,
    generated_at: nowIso(),
    threshold,
    files
  };
}

export function activate(context: vscode.ExtensionContext) {
  const wsFolder = vscode.workspace.workspaceFolders?.[0];
  const cfg = getConfig();
  const storeDir = wsFolder ? path.join(wsFolder.uri.fsPath, cfg.storePath) : cfg.storePath;
  const reportDir = wsFolder ? path.join(wsFolder.uri.fsPath, cfg.reportPath) : cfg.reportPath;
  ensureDir(storeDir); ensureDir(reportDir);

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  context.subscriptions.push(statusBar);
  updateStatusBar();

  // 命令监听用于归因
  const cmdsAny: any = vscode.commands as any;
  if (cmdsAny.onDidExecuteCommand) {
    context.subscriptions.push(cmdsAny.onDidExecuteCommand((e: any) => {
      lastCommand = { id: e.command, at: Date.now() };
    }));
  }

  // 文本变更监听
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(ev => {
    if (ev.contentChanges.length === 0) return;

    const now = Date.now();
    const cmdId = lastCommand?.id;
    const originByCmd = classifyByCommand(cmdId);
    const acceptWindow = getConfig().acceptWindowMs;

    const doc = ev.document;
    const fileAbs = doc.uri.fsPath;
    const fileRel = relPath(wsFolder, fileAbs);
    const privacy = getConfig().privacyLevel;

    for (const change of ev.contentChanges) {
      const text = change.text;
      if (!text) continue; // 只关心插入

      // 归因：仅当在窗口内才使用命令归因，否则unknown
      let origin: Origin = 'unknown';
      if (lastCommand && withinWindow(acceptWindow, lastCommand.at, now)) {
        origin = originByCmd;
      }

      // 按行拆分与哈希
      const lines = text.split(/\r?\n/);
      const lineHashes: string[] = [];
      let nonEmptyLines = 0;
      for (const l of lines) {
        // 统计口径：空行也计入新增行，但仅对非空行生成哈希
        if (l.length > 0) {
          lineHashes.push(fnv1a64(l));
          nonEmptyLines++;
        } else {
          lineHashes.push(fnv1a64(''));
        }
      }

      const evt: InsertEvent = {
        ts: nowIso(),
        file: privacy === 'strict' ? fnv1a64(fileRel) : fileRel,
        origin,
        lines: lines.length,
        lineHashes,
      };
      sessionEvents.push(evt);

      // 更新统计
      totals.lines_added += lines.length;
      inc(totals.by_origin, origin, lines.length);
      if (!totals.by_file[fileRel]) totals.by_file[fileRel] = { added: 0, ai: 0 };
      totals.by_file[fileRel].added += lines.length;
      if (origin === 'ai_inline' || origin === 'ai_completion' || origin === 'ai_tool') {
        totals.lines_ai += lines.length;
        totals.by_file[fileRel].ai += lines.length;
      }

      // 写事件日志（按天JSONL）
      const day = new Date();
      const yyyy = day.getFullYear();
      const mm = String(day.getMonth() + 1).padStart(2, '0');
      const dd = String(day.getDate()).padStart(2, '0');
      const jsonl = path.join(storeDir, `events-${yyyy}${mm}${dd}.jsonl`);
      const toStore = privacy === 'strict' ? { ...evt, file: evt.file, text: undefined } : evt;
      appendJSONL(jsonl, toStore);
    }

    updateStatusBar();
  }));

  // 显示会话统计
  context.subscriptions.push(vscode.commands.registerCommand('genlines.showSummary', async () => {
    const pct = totals.lines_added ? Math.round((totals.lines_ai / totals.lines_added) * 100) : 0;
    const byOriginStr = Object.entries(totals.by_origin).map(([k, v]) => `${k}:${v}`).join(', ');
    vscode.window.showInformationMessage(`AI行: ${totals.lines_ai}/${totals.lines_added} (${pct}%) | by_origin: ${byOriginStr}`);
  }));

  // 导出今日统计（会话级报告）
  context.subscriptions.push(vscode.commands.registerCommand('genlines.exportToday', async () => {
    const day = new Date();
    const yyyy = day.getFullYear();
    const mm = String(day.getMonth() + 1).padStart(2, '0');
    const dd = String(day.getDate()).padStart(2, '0');
    const report = {
      session_id: fnv1a64((vscode.env.sessionId || 'session') + '-' + nowIso()),
      generated_at: nowIso(),
      totals: {
        lines_added: totals.lines_added,
        lines_ai: totals.lines_ai,
        ratio: totals.lines_added ? totals.lines_ai / totals.lines_added : 0
      },
      by_origin: totals.by_origin,
      by_file: Object.entries(totals.by_file).map(([file, v]) => ({ path: file, added: v.added, ai: v.ai, ratio: v.added ? v.ai / v.added : 0 }))
    };
    const reportPath = path.join(reportDir, `session-${yyyy}${mm}${dd}.json`);
    writeJSON(reportPath, report);
    vscode.window.showInformationMessage(`GenLines: 已导出报告 ${path.relative(wsFolder?.uri.fsPath || '', reportPath)}`);
  }));

  // 推送提交报告到 git notes（包含 report + lineIndex 合并JSON）
  context.subscriptions.push(vscode.commands.registerCommand('genlines.pushNotes', async () => {
    try {
      const wsFolder = vscode.workspace.workspaceFolders?.[0];
      if (!wsFolder) {
        vscode.window.showWarningMessage('GenLines: 未找到工作区，无法推送 notes');
        return;
      }
      const cwd = wsFolder.uri.fsPath;
      const cfg2 = getConfig();
      const reportDir2 = path.join(cwd, cfg2.reportPath);
      const shas = getGitShas(cwd);
      if (!shas) {
        vscode.window.showWarningMessage('GenLines: 无法解析 git 提交（可能不是git仓库或缺少父提交）');
        return;
      }
      const { head } = shas;

      // 确保有提交报告
      const reportPath = path.join(reportDir2, `${head}.json`);
      if (!fs.existsSync(reportPath)) {
        await vscode.commands.executeCommand('genlines.generateCommitReport');
      }
      if (!fs.existsSync(reportPath)) {
        vscode.window.showErrorMessage('GenLines: 未找到提交报告，请先生成');
        return;
      }
      const reportObj = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

      // 确保有行级索引
      const lineIndexPath = path.join(reportDir2, `lineIndex-${head}.json`);
      if (!fs.existsSync(lineIndexPath)) {
        const idx = buildLineIndexForCommit(cwd, cfg2.privacyLevel, cfg2.aiEditThreshold, wsFolder);
        fs.writeFileSync(lineIndexPath, JSON.stringify(idx, null, 2), 'utf8');
      }
      const lineIndexObj = JSON.parse(fs.readFileSync(lineIndexPath, 'utf8'));

      // 合并写入 notes 的内容
      const noteCombined = { report: reportObj, lineIndex: lineIndexObj };
      const notePath = path.join(reportDir2, `notes-${head}.json`);
      fs.writeFileSync(notePath, JSON.stringify(noteCombined, null, 2), 'utf8');

      try { execSync('git config --add remote.origin.fetch "refs/notes/*:refs/notes/*"', { cwd }); } catch {}
      try { execSync('git fetch origin "refs/notes/*:refs/notes/*"', { cwd, stdio: 'ignore' }); } catch {}
      execSync(`git notes --ref=genlines add -f -F "${notePath}" ${head}`, { cwd, stdio: 'inherit' });
      execSync('git push origin refs/notes/genlines', { cwd, stdio: 'inherit' });
      vscode.window.showInformationMessage(`GenLines: 已推送 notes 至远端（commit ${head.slice(0,7)})`);
    } catch (err: any) {
      vscode.window.showErrorMessage(`GenLines: 推送 notes 失败 ${err?.message || err}`);
    }
  }));

  // 导出行级索引（当前提交）
  context.subscriptions.push(vscode.commands.registerCommand('genlines.exportLineIndex', async () => {
    try {
      const wsFolder = vscode.workspace.workspaceFolders?.[0];
      if (!wsFolder) { vscode.window.showWarningMessage('GenLines: 未找到工作区'); return; }
      const cwd = wsFolder.uri.fsPath;
      const cfg2 = getConfig();
      const idx = buildLineIndexForCommit(cwd, cfg2.privacyLevel, cfg2.aiEditThreshold, wsFolder);
      const outPath = path.join(cwd, cfg2.reportPath, `lineIndex-${idx.commit}.json`);
      ensureDir(path.dirname(outPath));
      fs.writeFileSync(outPath, JSON.stringify(idx, null, 2), 'utf8');
      vscode.window.showInformationMessage(`GenLines: 已导出行级索引 ${path.relative(wsFolder.uri.fsPath, outPath)}`);
    } catch (err: any) {
      vscode.window.showErrorMessage(`GenLines: 导出行级索引失败 ${err?.message || err}`);
    }
  }));

  // 生成当前提交报告（HEAD 相对 HEAD^ 的新增行统计）
  context.subscriptions.push(vscode.commands.registerCommand('genlines.generateCommitReport', async () => {
    try {
      if (!wsFolder) {
        vscode.window.showWarningMessage('GenLines: 未找到工作区，无法生成提交报告');
        return;
      }
      const cwd = wsFolder.uri.fsPath;
      const cfg2 = getConfig();
      const storeDir2 = path.join(cwd, cfg2.storePath);
      const reportDir2 = path.join(cwd, cfg2.reportPath);
      ensureDir(reportDir2);

      const shas = getGitShas(cwd);
      if (!shas) {
        vscode.window.showWarningMessage('GenLines: 无法解析 git 提交（可能不是git仓库或缺少父提交）');
        return;
      }
      const { head, parent } = shas;

      const addedByFile = computeAddedFromDiff(cwd, parent, head);
      const aiHashes = loadAiLineHashes(storeDir2);

      let lines_added = 0;
      let lines_ai = 0;
      const by_file_arr: { path: string; added: number; ai: number; ratio: number }[] = [];

      for (const [file, lines] of Object.entries(addedByFile)) {
        const added = lines.length;
        let ai = 0;
        for (const l of lines) {
          // 空白行不计入AI行（避免空行哈希误判）
          if (l.trim().length === 0) continue;
          const h = fnv1a64(l);
          if (aiHashes.has(h)) ai++;
        }
        lines_added += added;
        lines_ai += ai;
        const display = cfg2.privacyLevel === 'strict' ? fnv1a64(file) : file;
        by_file_arr.push({ path: display, added, ai, ratio: added ? ai / added : 0 });
      }

      const report = {
        commit: head,
        parent,
        generated_at: nowIso(),
        totals: { lines_added, lines_ai, ratio: lines_added ? lines_ai / lines_added : 0 },
        by_file: by_file_arr.sort((a,b)=> b.added - a.added)
      };

      const outPath = path.join(reportDir2, `${head}.json`);
      writeJSON(outPath, report);
      const pct = lines_added ? Math.round((lines_ai / lines_added) * 100) : 0;
      vscode.window.showInformationMessage(`GenLines: 提交 ${head.slice(0,7)} AI行 ${lines_ai}/${lines_added} (${pct}%)，已写入报告`);
    } catch (err: any) {
      vscode.window.showErrorMessage(`GenLines: 生成提交报告失败 ${err?.message || err}`);
    }
  }));
}

export function deactivate() {
  // no-op
}

