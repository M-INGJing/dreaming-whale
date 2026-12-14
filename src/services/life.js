'use strict';

/**
 * 她的一天：每日日程（当前在干嘛）+ 当天小事。
 *
 * 设计文档：docs/她的一天-日程机制设计.md
 *
 * 为什么要有它：以前「在干嘛」只有 14 条固定文案（persona/ACTIVITIES），
 * 按小时哈希选一条，所以她永远在「刷视频/闲着」。这里给她一份真实的日程：
 * 白天推进《AI打工实录》，晚上剪辑/休息，周末休息/旅行。
 *
 * 数据：<dataDir>/life/YYYY-MM-DD.json（当天唯一事实来源）
 *      <dataDir>/life/summaries.jsonl（最近生活摘要，滚动 30 天）
 *
 * 只负责「她自己的生活」，不碰聊天；聊天只读取 blockFor()/recentBlock()。
 */

const fs = require('node:fs');
const path = require('node:path');

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const SUMMARY_MAX_LINES = 30;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function dayKey(date = new Date()) {
  const d = new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function timeLabel(date = new Date()) {
  const d = new Date(date);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function dirOf(config) {
  return path.join(config.paths.dataDir, 'life');
}

function dayPath(config, date) {
  return path.join(dirOf(config), `${dayKey(date)}.json`);
}

function summariesPath(config) {
  return path.join(dirOf(config), 'summaries.jsonl');
}

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    ensureDir(file);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function writeText(file, text) {
  try {
    ensureDir(file);
    fs.writeFileSync(file, String(text), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function appendLine(file, line, maxLines = 0) {
  try {
    ensureDir(file);
    const rows = readLines(file);
    rows.push(String(line));
    const keep = maxLines ? rows.slice(-maxLines) : rows;
    fs.writeFileSync(file, keep.join('\n') + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

function minutesOf(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function block(st, en, activity, place, mood, storyStage) {
  const b = { start: st, end: en, activity, place, mood };
  if (storyStage) b.stage = storyStage;
  return b;
}

function weekIndex(date) {
  const d = new Date(date);
  const start = new Date(d.getFullYear(), 0, 1);
  return Math.floor((d - start) / (7 * 24 * 3600 * 1000));
}

/** 本周要做的集数标签：第 N 集（还没开新集就用「下一集」）。 */
function episodeLabel(config) {
  try {
    const story = require('./story');
    const last = story.latestEpisode(config);
    if (!last) return '下一集';
    if (last.stage === 'publish' || last.stage === 'review' || last.publishedAt) {
      return `第${Number(last.no || 0) + 1}集`;
    }
    return `第${last.no}集`;
  } catch {
    return '下一集';
  }
}

function workdayTemplate(ep) {
  return {
    theme: '创作日',
    blocks: [
      block('07:50', '08:40', '起床、煮咖啡、烤面包', '家', '困'),
      block('09:00', '11:30', `写《AI打工实录》${ep}的选题和大纲`, '书桌', '专注', 'outline'),
      block('12:00', '13:00', '午饭：番茄鸡蛋面', '家', '饿'),
      block('14:00', '17:30', `继续磨《AI打工实录》${ep}：把三幕和分镜定下来`, '书桌', '专注', 'storyboard'),
      block('18:30', '19:30', '晚饭，边吃边刷 B 站找灵感', '家', '放松'),
      block('20:00', '22:00', '看剧 / 整理素材，不碰工作', '沙发', '惬意'),
      block('23:30', '00:30', '洗澡、整理明天要用的参考', '家', '困'),
    ],
  };
}

function tuesdayTemplate(ep) {
  return {
    theme: '生成日',
    blocks: [
      block('07:50', '08:40', '起床、煮咖啡', '家', '困'),
      block('09:00', '11:30', `给《AI打工实录》${ep}跑 AI 生成画面`, '书桌', '专注', 'generate'),
      block('12:00', '13:00', '午饭：楼下小面', '家', '饿'),
      block('14:00', '17:30', '挑镜头、丢掉崩脸的废片，补生成', '书桌', '有点烦', 'generate'),
      block('18:30', '19:30', '晚饭', '家', '放松'),
      block('20:00', '22:00', '打游戏 / 追剧', '沙发', '惬意'),
      block('23:30', '00:20', '洗澡、早点睡', '家', '困'),
    ],
  };
}

function midweekTemplate(ep) {
  return {
    theme: '推进日',
    blocks: [
      block('07:50', '08:40', '起床、煮咖啡', '家', '困'),
      block('09:00', '11:30', `继续补《AI打工实录》${ep}卡住的镜头`, '书桌', '专注', 'generate'),
      block('12:00', '13:00', '午饭', '家', '饿'),
      block('14:00', '17:30', `整理${ep}的镜头顺序，标出要重做的`, '书桌', '专注', 'edit'),
      block('18:30', '19:30', '下楼取快递，顺手逛便利店', '楼下', '放松'),
      block('20:00', '22:00', '看剧 / 和朋友语音', '沙发', '惬意'),
      block('23:30', '00:30', '洗澡、刷手机', '家', '困'),
    ],
  };
}

function thursdayTemplate(ep) {
  return {
    theme: '配音剪辑日',
    blocks: [
      block('07:50', '08:40', '起床、煮咖啡', '家', '困'),
      block('09:00', '11:30', `给《AI打工实录》${ep}配音`, '书桌', '专注', 'voice'),
      block('12:00', '13:00', '午饭', '家', '饿'),
      block('14:00', '17:30', `粗剪${ep}，把节奏先顺出来`, '书桌', '专注', 'edit'),
      block('18:30', '20:00', '出门走走 / 看展找灵感', '外面', '放松'),
      block('20:30', '22:30', '回来接着剪', '书桌', '专注', 'edit'),
      block('23:30', '00:30', '洗澡、睡', '家', '困'),
    ],
  };
}

function fridayTemplate(ep) {
  return {
    theme: '发布日',
    blocks: [
      block('07:50', '08:40', '起床、煮咖啡', '家', '紧张'),
      block('09:00', '11:30', `精剪《AI打工实录》${ep}，对字幕`, '书桌', '专注', 'edit'),
      block('12:00', '13:00', '午饭', '家', '饿'),
      block('14:00', '16:00', `发布${ep}（存档）+ 写复盘`, '书桌', '满足', 'publish'),
      block('16:00', '17:30', '看数据、回评论', '书桌', '放松', 'review'),
      block('18:30', '20:00', '犒劳自己：点外卖 / 看剧', '家', '惬意'),
      block('23:30', '01:00', '洗澡、刷手机到困', '家', '困'),
    ],
  };
}

const TRAVEL_TEMPLATES = [
  {
    theme: '旅行日·小镇',
    blocks: [
      block('08:30', '09:30', '起床、收拾小包', '家', '兴奋'),
      block('10:00', '12:00', '坐车去周边小镇，路上听歌', '路上', '期待'),
      block('12:30', '14:00', '在小镇吃午饭，逛老街', '镇上', '开心'),
      block('14:30', '17:30', '拍照、买点小东西，给小蓝鲸带了纪念品', '镇上', '开心'),
      block('18:00', '19:30', '找家小店吃晚饭', '镇上', '满足'),
      block('20:30', '22:00', '回住处，累但开心', '家', '困'),
      block('23:00', '00:30', '洗澡、整理照片', '家', '困'),
    ],
  },
  {
    theme: '旅行日·海边',
    blocks: [
      block('08:00', '09:00', '早起赶车，买了两个包子', '路上', '困'),
      block('10:30', '12:30', '到海边，风大得头发乱飞', '海边', '开心'),
      block('12:30', '14:00', '在渔村吃面，老板多送了一碟小菜', '渔村', '满足'),
      block('14:30', '17:00', '沿着海边走，捡了几块圆石头', '海边', '放松'),
      block('17:30', '19:00', '看日落，给小蓝鲸拍了张照', '海边', '温柔'),
      block('20:30', '22:00', '坐车回来，车上睡着了', '路上', '困'),
      block('23:00', '00:30', '洗澡，把石头摆到窗台上', '家', '困'),
    ],
  },
  {
    theme: '旅行日·山里',
    blocks: [
      block('07:40', '08:30', '起床，装好水和面包', '家', '兴奋'),
      block('09:00', '11:00', '坐车进山，路上雾很大', '路上', '期待'),
      block('11:30', '13:00', '在半山腰吃自带午饭，遇到一只橘猫', '山里', '开心'),
      block('13:30', '16:30', '慢慢往上走，拍了很多树的照片', '山里', '专注'),
      block('17:00', '18:30', '下山，腿有点抖', '山里', '累'),
      block('19:00', '20:30', '在山脚吃热汤面', '山脚', '满足'),
      block('22:30', '00:00', '回家洗澡，倒头就睡', '家', '困'),
    ],
  },
  {
    theme: '看展日',
    blocks: [
      block('09:10', '09:50', '起床、煮咖啡，挑了件好穿的外套', '家', '期待'),
      block('10:30', '12:30', '坐地铁去看展，排队的人不少', '美术馆', '专注'),
      block('12:30', '13:30', '在展馆附近吃简餐', '外面', '放松'),
      block('14:00', '16:30', '二刷喜欢的几个展厅，记了一堆笔记', '美术馆', '开心'),
      block('17:00', '18:30', '在纪念品店给小蓝鲸买了个小徽章', '美术馆', '满足'),
      block('20:00', '21:30', '回家路上买了杯热的，慢慢走', '路上', '温柔'),
      block('23:00', '00:30', '整理笔记和照片', '家', '困'),
    ],
  },
];

function saturdayTemplate(ep, travel, idx = 0) {
  if (travel) {
    return TRAVEL_TEMPLATES[Math.abs(idx) % TRAVEL_TEMPLATES.length];
  }
  return {
    theme: '休息日',
    blocks: [
      block('09:20', '10:10', '赖床、刷手机、煮咖啡', '家', '懒'),
      block('10:30', '12:00', `轻松过一遍《AI打工实录》${ep}的素材`, '书桌', '放松'),
      block('12:00', '13:00', '午饭：番茄牛腩面', '家', '满足'),
      block('14:00', '17:00', '和朋友逛展 / 城市散步，拍参考图', '市区', '开心'),
      block('18:30', '20:00', '在外面吃饭，聊了聊下一集', '外面', '放松'),
      block('21:00', '23:00', '追剧，没碰工作', '沙发', '惬意'),
      block('23:30', '00:40', '洗澡、整理今天拍的图', '家', '困'),
    ],
  };
}

function sundayTemplate(ep) {
  return {
    theme: '收尾日',
    blocks: [
      block('09:30', '10:20', '赖床、刷手机', '家', '懒'),
      block('10:30', '12:00', '整理素材库，回看本周数据', '书桌', '放松', 'review'),
      block('12:00', '13:00', '午饭', '家', '饿'),
      block('14:00', '16:00', '大扫除 / 洗衣服，放着歌', '家', '放松'),
      block('16:30', '17:30', '想下周的选题，记两笔', '书桌', '专注', 'idea'),
      block('20:00', '22:30', '看剧 / 和朋友语音', '沙发', '惬意'),
      block('23:30', '00:30', '洗漱、早点睡', '家', '困'),
    ],
  };
}

/**
 * 生成某一天的骨架日程（确定性，不调模型）。
 * 周末每 travelEveryWeeks 周安排一次短途旅行。
 */
function skeleton(config, date = new Date()) {
  const d = new Date(date);
  const wd = d.getDay();
  const ep = episodeLabel(config);
  const lifeCfg = (config && config.life) || {};
  const every = Math.max(1, Number(lifeCfg.travelEveryWeeks) || 3);
  let tpl;
  if (wd === 1) tpl = workdayTemplate(ep);
  else if (wd === 2) tpl = tuesdayTemplate(ep);
  else if (wd === 3) tpl = midweekTemplate(ep);
  else if (wd === 4) tpl = thursdayTemplate(ep);
  else if (wd === 5) tpl = fridayTemplate(ep);
  else if (wd === 6) tpl = saturdayTemplate(ep, weekIndex(d) % every === 0, weekIndex(d));
  else tpl = sundayTemplate(ep);
  const blocks = tpl.blocks.slice();
  return {
    date: dayKey(d),
    weekday: WEEKDAYS[wd],
    kind: wd === 0 || wd === 6 ? 'weekend' : 'workday',
    theme: tpl.theme,
    wake: (blocks[0] && blocks[0].start) || '08:00',
    sleep: (blocks[blocks.length - 1] && blocks[blocks.length - 1].end) || '00:30',
    blocks,
    events: [],
    carryOver: [],
    status: 'planned',
    source: 'skeleton',
  };
}

function loadDay(config, date = new Date()) {
  return readJson(dayPath(config, date), null);
}

function ensureDay(config, date = new Date()) {
  const day = loadDay(config, date);
  if (day && Array.isArray(day.blocks) && day.blocks.length) return day;
  const fresh = skeleton(config, date);
  writeJson(dayPath(config, date), fresh);
  return fresh;
}

function saveDay(config, day) {
  return writeJson(dayPath(config, day.date), day);
}

/** 当前时段；跨零点的时段按 +24h 处理。 */
function currentBlock(day, now = new Date()) {
  if (!day || !Array.isArray(day.blocks)) return null;
  const cur = new Date(now).getHours() * 60 + new Date(now).getMinutes();
  for (const b of day.blocks) {
    const st = minutesOf(b.start);
    let en = minutesOf(b.end);
    if (st == null || en == null) continue;
    const s = st;
    let e = en;
    if (e <= s) e += 24 * 60;
    let c = cur;
    if (c < s && e > 24 * 60) c += 24 * 60;
    if (c >= s && c < e) return b;
  }
  return null;
}

/** 当天已经过去的时段，给「今天干嘛了」用（没有 events 时从日程推）。 */
function todayDigest(day, now = new Date()) {
  const events = (day.events || []).map((e) => (e && e.text ? e.text : String(e))).filter(Boolean);
  if (events.length) return events.slice(-5);
  const cur = new Date(now).getHours() * 60 + new Date(now).getMinutes();
  const rows = (day.blocks || [])
    .filter((b) => {
      const en = minutesOf(b.end);
      return en != null && (en <= cur || en < 6 * 60);
    })
    .map((b) => String(b.activity || '').replace(/^[^，。；]*?(起床|洗澡)[^，。；]*[，。；]?/, '').trim())
    .filter((x) => x && !/^(起床|洗澡|洗漱)/.test(x));
  return rows.slice(-3);
}

/** 注入聊天的状态块：【你现在】【今天】【这周剧】 */
function blockFor(config, now = new Date()) {
  const day = ensureDay(config, now);
  const lines = [];
  const cur = currentBlock(day, now);
  // 如果今天已经发布，日程里的「精剪/磨字幕」不再成立，覆盖成看数据/复盘
  let published = null;
  try {
    const ep = require('./story').latestEpisode(config);
    // publishedAt 是 ISO(UTC)，day.date 是本地日期；凌晨发布时 UTC 日期会差一天，必须都按本地算
    if (ep && ep.publishedAt) {
      const pd = new Date(ep.publishedAt);
      if (!Number.isNaN(pd.getTime())) {
        const localDate = `${pd.getFullYear()}-${String(pd.getMonth() + 1).padStart(2, '0')}-${String(pd.getDate()).padStart(2, '0')}`;
        if (localDate === day.date) published = ep;
      }
    }
  } catch { published = null; }
  if (cur) {
    const activity = published ? `第${published.no}集已经发布，正在看数据/复盘` : cur.activity;
    const place = published ? '家' : (cur.place || '家');
    const mood = published ? (published.mood || '松口气') : (cur.mood || '');
    lines.push(`【你现在】${timeLabel(now)}，${activity}（${place}，${mood}）`.replace('，，', '，'));
  }
  if (published) {
    lines.push(`【今晚】第${published.no}集今天已经发布（${Number(published.views) || 0} 播放），别再提精剪/磨字幕；聊看数据、复盘或下一集。`);
  }
  const digest = todayDigest(day, now);
  if (digest.length) lines.push(`【今天】${digest.join('；')}`);
  try {
    const story = require('./story');
    const s = story.blockFor(config);
    if (s) lines.push(s);
  } catch { /* 剧情模块不可用时只报生活 */ }
  if (lines.length) {
    lines.push('- 被问「在干嘛」只按【你现在】答；被问「今天干嘛了」只按【今天】答；不许说「刷视频/闲着/没干啥」，没有安排就说具体的休息。');
  }
  return lines.join('\n');
}

/** 最近几天的生活摘要，拼成记忆块的一小块。 */
function recentBlock(config, days = 3) {
  const rows = readLines(summariesPath(config)).slice(-Math.max(1, days));
  if (!rows.length) return '';
  return '【你最近的生活】\n' + rows.join('\n');
}

/** 记一条当天发生的事（聊天自述回写也走这里）。 */
function recordEvent(config, text, now = new Date(), source = 'life') {
  const t = String(text || '').trim();
  if (!t) return false;
  const day = ensureDay(config, now);
  const list = Array.isArray(day.events) ? day.events : [];
  let care = null;
  try { care = require('./care'); } catch { care = null; }
  const dup = list.some((e) => {
    const old = String(e && e.text ? e.text : e);
    if (!care || typeof care.textSimilarity !== 'function') return old === t;
    return care.textSimilarity(old, t) >= 0.6;
  });
  if (dup) return false;
  list.push({ text: t, ts: new Date(now).getTime(), source });
  day.events = list.slice(-20);
  saveDay(config, day);
  return true;
}

function eventsToday(config, now = new Date()) {
  const day = ensureDay(config, now);
  return (day.events || []).map((e) => (e && e.text ? e.text : String(e))).filter(Boolean);
}

/**
 * 月底收尾：把当月发布数据 + 当月日程摘要汇总成一份月度归档。
 * 只在每月最后一天 close 时生成。
 */
function maybeMonthlySummary(config, day) {
  try {
    const d = new Date(`${day.date}T12:00:00`);
    const end = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    if (d.getDate() !== end.getDate()) return '';
    const month = day.date.slice(0, 7);
    const lines = readLines(path.join(dirOf(config), `${month}.md`));
    let eps = [];
    try {
      eps = require('./story').listEpisodes(config).filter((e) => {
      const d = new Date(e.publishedAt || '');
      if (Number.isNaN(d.getTime())) return false;
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` === month;
    });
    } catch { eps = []; }
    const out = [`# ${month} 月度归档`, '', `共记录 ${lines.length} 天。`];
    if (eps.length) {
      out.push('', '本月发布：');
      for (const e of eps) {
        out.push(`- 第${e.no}集《${String(e.title || '').replace(/^第\d+集·?/, '')}》：${e.views} 播放 / ${e.likes || 0} 赞${e.retro ? '｜' + e.retro : ''}`);
      }
    }
    out.push('', '最近几天：', ...lines.slice(-7).map((x) => '- ' + x.replace(/^- /, '')));
    writeText(path.join(dirOf(config), `${month}-summary.md`), out.join('\n') + '\n');
    return month;
  } catch {
    return '';
  }
}

/**
 * 当天收尾：写摘要、把创作/生活事件写进 self-card。
 * 幂等：同一天重复调用只更新摘要与事件，不重复追加。
 */
function closeDay(config, date = new Date(), opts = {}) {
  const day = loadDay(config, date);
  if (!day) return { ok: false, reason: 'no_day' };
  const events = (day.events || []).map((e) => (e && e.text ? e.text : String(e))).filter(Boolean);
  const summary = `${day.date.slice(5)} ${day.weekday}：${day.theme}` + (events.length ? '｜' + events.slice(0, 2).join('；') : '');
  // 摘要按日期去重覆盖
  const rows = readLines(summariesPath(config)).filter((row) => !row.startsWith(day.date.slice(5) + ' '));
  rows.push(summary);
  try {
    ensureDir(summariesPath(config));
    fs.writeFileSync(summariesPath(config), rows.slice(-SUMMARY_MAX_LINES).join('\n') + '\n', 'utf8');
  } catch { /* 摘要写失败不影响主流程 */ }
  // 月度归档（data/life/YYYY-MM.md）：翻旧账时按天能看到一句摘要
  try {
    appendLine(path.join(dirOf(config), `${day.date.slice(0, 7)}.md`), `- ${summary}`, 0);
  } catch { /* 归档失败不影响主流程 */ }
  // 写进 self-card
  try {
    const selfCard = require('../memory/selfCard');
    const card = selfCard.load(config);
    for (const text of events.slice(-4)) {
      selfCard.upsert(card.events, { text, ts: Date.now(), source: 'life:' + day.date }, selfCard.MAX_EVENTS);
    }
    card.state = events.length ? `今天：${events.slice(-1)[0]}` : card.state;
    card.updatedAt = Date.now();
    selfCard.save(config, card);
  } catch { /* self-card 不可用就跳过 */ }
  day.status = 'closed';
  saveDay(config, day);
  const monthSummary = maybeMonthlySummary(config, day);
  return { ok: true, summary, monthSummary };
}

module.exports = {
  maybeMonthlySummary,
  TRAVEL_TEMPLATES,
  WEEKDAYS,
  dayKey,
  timeLabel,
  dirOf,
  dayPath,
  summariesPath,
  skeleton,
  loadDay,
  ensureDay,
  saveDay,
  currentBlock,
  blockFor,
  recentBlock,
  recordEvent,
  eventsToday,
  closeDay,
  episodeLabel,
  minutesOf,
};
