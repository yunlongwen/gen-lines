import { execSync } from 'node:child_process';
import fs from 'node:fs';

function sh(cmd) {
  return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

function safeSh(cmd) {
  try { return sh(cmd); } catch { return null; }
}

function getHeadSha() {
  return sh('git rev-parse HEAD').trim();
}

function readNotes(sha) {
  return safeSh(`git notes --ref=genlines show ${sha}`);
}

function readFileReport(sha) {
  const p = `.genlines/reports/${sha}.json`;
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

function parseNote(jsonStr) {
  try {
    const obj = JSON.parse(jsonStr);
    if (obj && obj.report && obj.lineIndex) return obj;          // 新格式：{ report, lineIndex }
    if (obj && obj.totals) return { report: obj, lineIndex: null }; // 旧格式：只有report
  } catch {}
  return null;
}

function metricsFrom(report, lineIndex) {
  // 默认汇总（旧版只有report）
  const total = report?.totals?.lines_added || 0;
  const aiIntro = report?.totals?.lines_ai || 0; // 历史引入AI行（仅供参考）

  // 新版：按行级索引计算“当前AI行”和“ai->manual转移”
  let aiCurrent = 0;
  let aiToManual = 0;
  if (lineIndex && Array.isArray(lineIndex.files)) {
    for (const f of lineIndex.files) {
      for (const h of (f.hunks || [])) {
        for (const l of (h.lines || [])) {
          if (l.status_prev === 'AI' && l.status_current === 'manual') aiToManual++;
          if (l.status_current === 'AI') aiCurrent++;
        }
      }
    }
  } else {
    // 回退：无法计算当前AI行，使用引入AI行
    aiCurrent = aiIntro;
  }
  return { total, aiIntro, aiCurrent, aiToManual };
}

function writeMetricsJson(m) {
  const metrics = [
    { name: 'genlines_lines_added', value: m.total },
    { name: 'genlines_lines_ai_introduced', value: m.aiIntro },
    { name: 'genlines_lines_ai_current', value: m.aiCurrent },
    { name: 'genlines_ai_to_manual', value: m.aiToManual },
    { name: 'genlines_ratio_current', value: m.total ? Number((m.aiCurrent / m.total).toFixed(4)) : 0 }
  ];
  fs.writeFileSync('gl-metrics.json', JSON.stringify(metrics, null, 2));
}

function postMrNote(text) {
  const token = process.env.GITLAB_TOKEN;
  const proj = process.env.CI_PROJECT_ID;
  const iid = process.env.CI_MERGE_REQUEST_IID;
  const api = process.env.CI_API_V4_URL;
  if (!token || !proj || !iid || !api) {
    console.log('Missing env for MR note. Skip.');
    return;
  }
  const cmd = `curl --silent --show-error --fail -X POST -H "PRIVATE-TOKEN: ${token}" --data-urlencode "body=${text}" "${api}/projects/${proj}/merge_requests/${iid}/notes"`;
  safeSh(cmd);
}

function summarize(rep, idx, m) {
  const pct = m.total ? Math.round((m.aiCurrent / m.total) * 100) : 0;
  let note = `GenLines: 当前AI行 ${m.aiCurrent}/${m.total} (${pct}%)`;
  if (m.aiToManual > 0) note += `\n转移(ai→manual): ${m.aiToManual}`;

  // 文件Top（优先 lineIndex，否则 report）
  let top = [];
  if (idx && Array.isArray(idx.files)) {
    const perFile = [];
    for (const f of idx.files) {
      let added = 0, ai = 0;
      for (const h of (f.hunks||[])) {
        added += (h.lines||[]).length;
        for (const l of (h.lines||[])) if (l.status_current === 'AI') ai++;
      }
      perFile.push({ path: f.path, added, ai, ratio: added ? ai/added : 0 });
    }
    top = perFile.sort((a,b)=> b.ai - a.ai).slice(0,5).map(x=>`- ${x.path}: ${x.ai}/${x.added} (${Math.round(x.ratio*100)}%)`);
  } else if (rep && Array.isArray(rep.by_file)) {
    top = rep.by_file.slice(0,5).map(x => `- ${x.path}: ${x.ai}/${x.added} (${Math.round((x.ratio||0)*100)}%)`);
  }
  if (top.length) note += `\nTop 文件:\n${top.join('\n')}`;
  return note;
}

function main() {
  const sha = getHeadSha();
  let parsed = null;
  const notes = readNotes(sha);
  if (notes) parsed = parseNote(notes);
  let rep = parsed?.report || null;
  const idx = parsed?.lineIndex || null;
  if (!rep) {
    const fallback = readFileReport(sha);
    if (fallback) {
      try { rep = JSON.parse(fallback); } catch {}
    }
  }
  if (!rep && !idx) {
    console.log('GenLines: no report/lineIndex found for', sha);
    writeMetricsJson({ total: 0, aiIntro: 0, aiCurrent: 0, aiToManual: 0 });
    return;
  }

  const m = metricsFrom(rep, idx);
  writeMetricsJson(m);
  const note = summarize(rep, idx, m);
  console.log(note);
  postMrNote(note);
}

main();
