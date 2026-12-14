#!/usr/bin/env node
/* 目的地库审计 + 回归渲染。零依赖，但需要本机有 jsdom（WorkBuddy 自带）。
   用法：node tools/audit.js
   新增目的地时跑一遍：字段缺失、门户缺英文名、签证缺英文、英文模式中文残留、行程重复都会在这里报出来。 */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
let JSDOM;
try {
  JSDOM = require('jsdom').JSDOM;
} catch (e) {
  for (const p of [process.env.HOME + '/.workbuddy/binaries/node/workspace/node_modules/jsdom']) {
    try { JSDOM = require(p).JSDOM; } catch (e2) {}
  }
}
if (!JSDOM) { console.error('jsdom not found'); process.exit(2); }

const problems = [];
const flag = (m) => problems.push(m);
const CJK = /[\u4e00-\u9fff]/;

function load(url) {
  const dom = new JSDOM(html, { url, runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window;
  const api = w.eval('({DESTS, CITIES, EN, PORTS, PORT_EN, HIDDEN, THEMES, GATEWAY_EN, VISA_EN, AUD_ZH, AREA_BY_REGION, view, renderResult, scoreDest, buildPool, applyLang, renderCatalog, cat, state})');
  return { dom, w, api };
}

const { w, api } = load('https://local.test/index.html');
const { DESTS, EN, PORTS, PORT_EN, THEMES, GATEWAY_EN, VISA_EN, AUD_ZH, AREA_BY_REGION } = api;
const HIDDEN = w.eval('HIDDEN');

/* DOMContentLoaded 之后页面才会跑自己的 init()，事件监听这时才挂上 */
function ready(w){
  if (w.document.readyState !== 'loading') return Promise.resolve();
  return new Promise(r => w.document.addEventListener('DOMContentLoaded', () => r(), { once: true }));
}

async function main(){
await ready(w);
/* ---------- 1. 数据完整性 ---------- */
const names = DESTS.map(d => d.name);
if (new Set(names).size !== names.length) flag('目的地重名');
const REQ = ['name', 'region', 'scope', 'lat', 'lon', 'tags', 'months', 'minDays', 'maxDays', 'perDay', 'gateway', 'stay', 'food', 'blurb', 'highlights', 'tip', 'audience', 'area'];
DESTS.forEach(d => {
  const miss = REQ.filter(k => d[k] === undefined || d[k] === '' || (Array.isArray(d[k]) && !d[k].length));
  if (miss.length) flag(`${d.name}: 缺字段 ${miss.join(',')}`);
  if (d.scope === 'a' && !d.visa) flag(`${d.name}: 出境缺 visa`);
  if (!THEMES.every(() => true) || !d.tags.every(t => THEMES.includes(t))) flag(`${d.name}: 标签不在 THEMES 内`);
  if (!d.months.length || !d.months.every(m => m >= 1 && m <= 12)) flag(`${d.name}: months 非法`);
  if (d.minDays > d.maxDays || d.minDays < 1) flag(`${d.name}: minDays/maxDays 非法`);
  if (!(d.perDay > 0)) flag(`${d.name}: perDay 非法`);
  if (!AREA_BY_REGION[d.region]) flag(`${d.name}: region「${d.region}」未登记在 AREA_BY_REGION`);
  if (d.highlights.length < 5) flag(`${d.name}: highlights 少于 5 条`);
  if (!PORTS[d.name] || !PORTS[d.name].length) flag(`${d.name}: 没有落地门户`);
  (PORTS[d.name] || []).forEach(p => { if (!PORT_EN[p.n]) flag(`${d.name}: 门户「${p.n}」缺英文名`); });
  const e = EN[d.name];
  if (!e) flag(`${d.name}: 缺英文内容`);
  else ['n', 'r', 'b', 't', 'f', 's', 'a'].forEach(k => { if (!e[k]) flag(`${d.name}: 英文缺 ${k}`); });
  if (!e || !e.h || e.h.length < 5) flag(`${d.name}: 英文 highlights 少于 5 条`);
  if (!AUD_ZH[d.name]) flag(`${d.name}: AUD_ZH 缺适合人群`);
  if (d.scope === 'a' && !GATEWAY_EN[d.name]) flag(`${d.name}: 缺英文接驳`);
  if (d.scope === 'a' && !VISA_EN[d.visa]) flag(`${d.name}: 签证「${d.visa}」缺英文`);
});

/* ---------- 2. 全量渲染（中英 × 4 种天数 × 3 个出发城市） ---------- */
const CITIES = api.CITIES;
let rendered = 0, dup = 0, leak = 0, broken = 0;
const stats = { hot: 0, hidden: 0, d: 0, a: 0 };
DESTS.forEach(d => { stats[d.tier]++; stats[d.scope]++; });

for (const lang of ['zh', 'en']) {
  for (const days of [1, 2, 3, 5, 7, 10]) {
    for (const city of ['深圳', '北京', '成都']) {
      w.eval(`applyLang('${lang}')`);
      const st = w.eval('state');
      st.origin = city;
      st.hub = CITIES.find(c => c.n === city).hubs[0];
      const s = new Date('2027-04-03');
      const t2 = new Date(s); t2.setDate(t2.getDate() + days - 1);
      const iso = (x) => x.toISOString().slice(0, 10);
      st.start = iso(s); st.end = iso(t2); st.days = days;
      DESTS.forEach(d => {
        try {
          w.eval(`renderResult(scoreDest(DESTS.find(x => x.name === ${JSON.stringify(d.name)})))`);
          rendered++;
          const text = w.document.getElementById('result').textContent;
          if (/undefined|NaN|\[object/.test(text)) { broken++; flag(`${lang}/${days}天/${d.name}: 渲染出现 undefined/NaN`); }
          if (lang === 'en' && CJK.test(text)) { leak++; flag(`en/${days}天/${d.name}: 英文模式有中文残留: ${text.match(/.{0,12}[\u4e00-\u9fff]+.{0,12}/)[0]}`); }
          const titles = [...w.document.querySelectorAll('#result .days > li > b, #result .days .day-title')].map(x => x.textContent);
          const uniq = new Set(titles);
          if (uniq.size !== titles.length) { dup++; flag(`${lang}/${days}天/${d.name}: 日标题重复 ${titles.join(' / ')}`); }
        } catch (err) {
          broken++; flag(`${lang}/${days}天/${d.name}: 渲染抛错 ${err.message}`);
        }
      });
    }
  }
}

/* ---------- 3. 目的地库：筛选与直达 ---------- */
w.eval("applyLang('zh')");
const cat = w.eval('cat');
const gridCount = () => w.document.querySelectorAll('#catGrid .cat-card').length;
if (gridCount() !== DESTS.length) flag(`目的地库默认应展示 ${DESTS.length} 个，实际 ${gridCount()}`);
const filterCases = [['area', '西北'], ['theme', '滑雪'], ['month', '12'], ['area', ''], ['theme', ''], ['month', '0']];
filterCases.forEach(([k, v]) => {
  if (k === 'month') cat.month = Number(v); else cat[k] = v;
  w.eval('renderCatalog()');
  const cards = [...w.document.querySelectorAll('#catGrid .cat-card')];
  const expect = DESTS.filter(d =>
    (!cat.area || d.area === cat.area) && (!cat.theme || d.tags.includes(cat.theme)) && (!cat.month || d.months.includes(+cat.month))).length;
  if (cards.length !== expect) flag(`目的地库筛选 ${k}=${v}: 期望 ${expect} 实际 ${cards.length}`);
});
w.eval("cat.area=''; cat.theme=''; cat.month=0; renderCatalog()");
const pick = w.document.querySelector('#catGrid .cat-card').dataset.catName;
w.document.querySelector('#catGrid .cat-card').click();
if (w.document.getElementById('result').hidden) flag('点击目的地库卡片后结果区未显示');
if (!w.document.getElementById('result').textContent.includes(w.eval(`view(DESTS.find(x => x.name === ${JSON.stringify(pick)})).name`))) flag('目的地库打开的目的的地与结果不一致');
w.eval("applyLang('en')");
const enCard = w.document.getElementById('catalog').textContent;
if (CJK.test(enCard)) flag('目的地库英文模式有中文残留: ' + enCard.match(/.{0,10}[\u4e00-\u9fff]+.{0,10}/)[0]);
w.eval("applyLang('zh')");

/* ---------- 4. 预览面板场景（无存储权限） ---------- */
const noStore = load('about:blank');
await ready(noStore.w);
try {
  noStore.w.eval("applyLang('en'); renderResult(scoreDest(DESTS[0]))");
  if (noStore.w.document.getElementById('result').hidden) flag('无存储环境下结果未渲染');
} catch (err) { flag('无存储环境抛错: ' + err.message); }

/* ---------- 报告 ---------- */
const themes = {};
DESTS.forEach(d => d.tags.forEach(t => { themes[t] = (themes[t] || 0) + 1; }));
const areas = {};
DESTS.forEach(d => { areas[d.area] = (areas[d.area] || 0) + 1; });
console.log(`目的地 ${DESTS.length} 个 · 热门 ${stats.hot} / 小众 ${stats.hidden} · 国内 ${stats.d} / 出境 ${stats.a}`);
console.log('地域: ' + Object.entries(areas).map(([k, v]) => `${k} ${v}`).join(' · '));
console.log('主题: ' + Object.entries(themes).map(([k, v]) => `${k} ${v}`).join(' · '));
const monthCover = Array.from({ length: 12 }, (_, i) => DESTS.filter(d => d.months.includes(i + 1)).length);
console.log('各月可用: ' + monthCover.map((n, i) => `${i + 1}月 ${n}`).join(' · '));
console.log(`渲染 ${rendered} 组 · 重复 ${dup} · 中文残留 ${leak} · 异常 ${broken}`);
if (problems.length) {
  console.log(`\n✗ ${problems.length} 个问题`);
  problems.slice(0, 60).forEach(p => console.log('  - ' + p));
  process.exit(1);
}
console.log('\n✓ 全部通过');
}

main().catch(e => { console.error(e); process.exit(2); });
