/**
 * Tether -> Notion sync
 *
 * Reads the markdown files in the "Tether Inbox" Google Drive folder (and its
 * subfolders), and keeps one row per idea in the Notion "Ideas" database.
 * Dated follow-up files (slug-YYYY-MM-DD.md, slug-YYYY-MM-DD-2.md or
 * slug-YYYY-MM-DD-some-words.md) are merged into their idea's row.
 *
 * Settings live in Project Settings > Script properties (never in this code):
 *   NOTION_TOKEN        your Notion integration's secret
 *   NOTION_DATABASE_ID  the id of your Notion Ideas database
 *   TETHER_FOLDER_ID    optional, the Drive folder id if the name is not unique
 *
 * Run setup() once. It checks the settings and adds a nightly trigger.
 * Run sync() once to fill every row with the full text. If there is more work
 * than fits in one run, it schedules itself again a minute later.
 */

var CFG = {
  FOLDER_NAME: 'Tether Inbox',
  NOTION_VERSION: '2022-06-28',
  NIGHTLY_HOUR: 2,              // 2 AM in the project's time zone
  MAX_RUN_MS: 4.5 * 60 * 1000,  // stop early, Apps Script allows 6 minutes
  PAUSE_MS: 350,                // stay under Notion's 3 requests per second
  CHUNK: 90                     // blocks per append request (Notion max 100)
};

// ---------------------------------------------------------------- setup

function setup() {
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('NOTION_TOKEN') || !p.getProperty('NOTION_DATABASE_ID')) {
    throw new Error('Add NOTION_TOKEN and NOTION_DATABASE_ID under Project Settings > Script properties first.');
  }
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sync') ScriptApp.deleteTrigger(t);
  });
  p.deleteProperty('RESUME_TRIGGER_ID');
  ScriptApp.newTrigger('sync').timeBased().everyDays(1).atHour(CFG.NIGHTLY_HOUR).create();
  notion_('get', '/databases/' + dbId_());   // fails early if the database is not shared
  Logger.log('Nightly sync is set for about %s:00. Now run sync() once.', CFG.NIGHTLY_HOUR);
}

// ---------------------------------------------------------------- main

function sync() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { Logger.log('Another sync is running.'); return; }
  try {
    clearResumeTrigger_();
    var started = Date.now();
    var props = PropertiesService.getScriptProperties();
    var groups = buildGroups_(listMarkdownFiles_());
    var slugs = Object.keys(groups).sort(function (a, b) {
      return groups[b].latest - groups[a].latest;
    });
    var done = 0, skipped = 0, left = 0;
    for (var i = 0; i < slugs.length; i++) {
      var slug = slugs[i], g = groups[slug];
      if (props.getProperty('g_' + slug) === g.signature) { skipped++; continue; }
      if (Date.now() - started > CFG.MAX_RUN_MS) { left++; continue; }
      if (!syncGroup_(slug, g, props, started + CFG.MAX_RUN_MS)) { left++; continue; }
      props.setProperty('g_' + slug, g.signature);
      done++;
    }
    Logger.log('Synced %s ideas, %s unchanged, %s left for the next run.', done, skipped, left);
    if (left > 0) scheduleResume_();
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- Drive

function tetherFolder_() {
  var id = PropertiesService.getScriptProperties().getProperty('TETHER_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  var it = DriveApp.getFoldersByName(CFG.FOLDER_NAME);
  if (!it.hasNext()) throw new Error('No Drive folder named ' + CFG.FOLDER_NAME);
  return it.next();
}

function listMarkdownFiles_() {
  var out = [];
  (function walk(folder, label) {
    var files = folder.getFiles();
    while (files.hasNext()) {
      var f = files.next();
      if (!/\.md$/i.test(f.getName()) || f.isTrashed()) continue;
      out.push({ file: f, id: f.getId(), name: f.getName(), folder: label,
                 created: f.getDateCreated(), updated: f.getLastUpdated(), url: f.getUrl() });
    }
    var subs = folder.getFolders();
    while (subs.hasNext()) { var s = subs.next(); walk(s, s.getName()); }
  })(tetherFolder_(), 'Inbox');
  return out;
}

var DATED = /-(\d{4}-\d{2}-\d{2})(?:-(\d+))?$/;
var LABELLED = /^(.+)-(\d{4}-\d{2}-\d{2})-(.+)$/;   // words after the date

function buildGroups_(files) {
  var groups = {}, labelled = [];
  function add(slug, f) { (groups[slug] = groups[slug] || { files: [] }).files.push(f); }
  files.forEach(function (f) {
    var stem = f.name.replace(/\.md$/i, '');
    var m = stem.match(DATED);
    f.date = m ? m[1] : null;
    f.seq = m && m[2] ? Number(m[2]) : (m ? 1 : 0);
    f.label = '';
    if (!m && LABELLED.test(stem)) { labelled.push(f); return; }
    add(stem.replace(DATED, ''), f);
  });
  // "x-2026-12-23-rollover.md" is a follow-up to x only if x exists and both have
  // the same title. Otherwise the date is part of the name and it is its own idea.
  var joins = labelled.map(function (f) {
    var m = f.name.replace(/\.md$/i, '').match(LABELLED), g = groups[m[1]];
    if (!g) return null;
    var main = g.files.filter(function (x) { return !x.date; })[0] || g.files[0];
    return sameTitle_(titleOf_(f, m[1]), titleOf_(main, m[1])) ? m : null;
  });
  labelled.forEach(function (f, i) {
    var m = joins[i];
    if (!m) { add(f.name.replace(/\.md$/i, ''), f); return; }
    f.date = m[2];
    f.seq = 1;
    f.label = m[3].replace(/-/g, ' ');
    add(m[1], f);
  });
  // A dated file whose idea has no base file of the same name is merged by title
  // (for example "x-spec-2026-12-12.md" whose title matches "x.md").
  var titleToSlug = {};
  Object.keys(groups).forEach(function (s) {
    var base = groups[s].files.filter(function (f) { return !f.date; })[0];
    if (base) titleToSlug[titleOf_(base, s)] = s;
  });
  Object.keys(groups).forEach(function (s) {
    var g = groups[s];
    if (g.files.some(function (f) { return !f.date; })) return;
    var t = titleOf_(g.files[0], s);
    var target = titleToSlug[t];
    if (target && target !== s) {
      groups[target].files = groups[target].files.concat(g.files);
      delete groups[s];
    }
  });
  Object.keys(groups).forEach(function (s) {
    var g = groups[s];
    g.latest = Math.max.apply(null, g.files.map(function (f) { return f.updated.getTime(); }));
    var sig = g.files.map(function (f) { return f.id + ':' + f.updated.getTime(); }).sort().join('|');
    g.signature = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, sig));
  });
  return groups;
}

function sameTitle_(a, b) {
  function norm(t) { return t.toLowerCase().replace(/\s+/g, ' ').trim(); }
  return norm(a) === norm(b);
}

// Oldest first. Several files can share a date, so the time they were made decides.
function byDate_(a, b) {
  var da = a.date || '0000', db = b.date || '0000';
  if (da !== db) return da < db ? -1 : 1;
  return (a.created - b.created) || (a.seq - b.seq);
}

// Titles are cached so a nightly run reads only files that changed.
function titleOf_(f, slug) {
  var props = PropertiesService.getScriptProperties();
  var key = 't_' + f.id;
  var cached = props.getProperty(key);
  if (cached) {
    var parts = cached.split('\u0001');
    if (parts[0] === String(f.updated.getTime())) return parts[1];
  }
  var t = parse_(read_(f)).meta.title || slug;
  props.setProperty(key, f.updated.getTime() + '\u0001' + t.slice(0, 400));
  return t;
}

function read_(f) {
  if (f.text === undefined) f.text = f.file.getBlob().getDataAsString('UTF-8');
  return f.text;
}

// ---------------------------------------------------------------- one idea

// Returns false if time ran out before the old text was cleared. The next run picks it up.
function syncGroup_(slug, g, props, deadline) {
  g.files.forEach(function (f) { f.parsed = parse_(read_(f)); });
  var bases = g.files.filter(function (f) { return !f.date; })
    .sort(function (a, b) { return b.updated - a.updated; });
  var updates = g.files.filter(function (f) { return f.date; }).sort(byDate_);
  var main = bases[0] || updates[0];
  var latest = g.files.slice().sort(byDate_).pop();

  var meta = main.parsed.meta;
  var tags = {};
  g.files.forEach(function (f) {
    splitList_(f.parsed.meta.tags).forEach(function (t) {
      t = t.toLowerCase().replace(/,/g, ' ').trim().slice(0, 100);
      if (t) tags[t] = true;
    });
  });
  var topic = '';
  updates.concat([]).reverse().concat(bases).some(function (f) {
    if (f.parsed.meta.topic) { topic = f.parsed.meta.topic; return true; }
    return false;
  });

  var properties = {
    'Name': { title: rt_(meta.title || slug) },
    'Summary': { rich_text: rt_(meta.summary || '') },
    'Project': { rich_text: rt_(meta.project || '') },
    'Tags': { multi_select: Object.keys(tags).slice(0, 100).map(function (t) { return { name: t }; }) },
    'Updated': { date: { start: Utilities.formatDate(new Date(g.latest), Session.getScriptTimeZone(), 'yyyy-MM-dd') } },
    'Folder': { select: { name: main.folder } },
    'Source file': { rich_text: rt_(bases.map(function (f) { return f.name; }).join(', ') || main.name) },
    'Drive link': { url: main.url },
    'Slug': { rich_text: rt_(slug) }
  };
  var kind = (latest.parsed.meta.kind || meta.kind || '').trim();
  properties['Kind'] = { select: kind ? { name: kind } : null };
  properties['Topic'] = { select: topic ? { name: topic.trim() } : null };

  var blocks = [];
  blocks.push(para_([{ text: 'Synced from ', gray: true }, { text: main.name, link: main.url }, { text: ' in the Tether Inbox folder.', gray: true }]));
  blocks = blocks.concat(mdToBlocks_(main.parsed.body));
  bases.slice(1).forEach(function (f) {
    blocks.push(heading_(2, 'Earlier version'));
    blocks.push(para_([{ text: 'From ', gray: true }, { text: f.name, link: f.url }]));
    blocks = blocks.concat(mdToBlocks_(f.parsed.body));
  });
  updates.forEach(function (f) {
    if (f === main) return;
    blocks.push(divider_());
    blocks.push(heading_(2, 'Update ' + f.date + (f.label ? ' (' + f.label + ')' : f.seq > 1 ? ' (' + f.seq + ')' : '')));
    var line = [{ text: 'From ', gray: true }, { text: f.name, link: f.url }];
    if (f.parsed.meta.summary) line.push({ text: ': ' + f.parsed.meta.summary, italic: true });
    blocks.push(para_(line));
    blocks = blocks.concat(mdToBlocks_(f.parsed.body));
  });

  var pageId = findPage_(slug, props);
  if (pageId) {
    notion_('patch', '/pages/' + pageId, { properties: properties });
    if (!clearChildren_(pageId, deadline)) return false;
  } else {
    var created = notion_('post', '/pages', { parent: { database_id: dbId_() }, properties: properties });
    pageId = created.id;
  }
  props.setProperty('p_' + slug, pageId);
  for (var i = 0; i < blocks.length; i += CFG.CHUNK) {
    notion_('patch', '/blocks/' + pageId + '/children', { children: blocks.slice(i, i + CFG.CHUNK) });
  }
  return true;
}

function findPage_(slug, props) {
  var cached = props.getProperty('p_' + slug);
  if (cached) {
    var page = notion_('get', '/pages/' + cached, null, true);
    if (page && !page.archived && !page.in_trash) return cached;
  }
  var res = notion_('post', '/databases/' + dbId_() + '/query', {
    filter: { property: 'Slug', rich_text: { equals: slug } }, page_size: 10
  });
  return res.results.length ? res.results[0].id : null;
}

function clearChildren_(pageId, deadline) {
  var cursor = null, ids = [];
  do {
    var res = notion_('get', '/blocks/' + pageId + '/children?page_size=100' + (cursor ? '&start_cursor=' + cursor : ''));
    res.results.forEach(function (b) {
      if (b.type !== 'child_page' && b.type !== 'child_database') ids.push(b.id);
    });
    cursor = res.has_more ? res.next_cursor : null;
  } while (cursor);
  for (var i = 0; i < ids.length; i++) {
    if (Date.now() > deadline) return false;
    notion_('delete', '/blocks/' + ids[i]);
  }
  return true;
}

// ---------------------------------------------------------------- front matter

function parse_(text) {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  text = text.replace(/\r\n?/g, '\n');
  var meta = {}, body = text;
  var m = text.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (m) {
    body = text.slice(m[0].length);
    m[1].split('\n').forEach(function (line) {
      var kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      if (kv) meta[kv[1].toLowerCase()] = unquote_(kv[2].trim());
    });
  }
  return { meta: meta, body: body };
}

function unquote_(s) {
  var q = s.match(/^(["'])([\s\S]*)\1$/);
  return q ? q[2] : s;
}

function splitList_(s) {
  if (!s) return [];
  return s.replace(/^\[|\]$/g, '').split(',').map(function (x) { return unquote_(x.trim()); })
    .filter(function (x) { return x; });
}

// ---------------------------------------------------------------- markdown to blocks

var LANGS = { js: 'javascript', ts: 'typescript', py: 'python', sh: 'shell', bash: 'shell', zsh: 'shell',
  yml: 'yaml', md: 'markdown', json: 'json', html: 'html', css: 'css', sql: 'sql', java: 'java',
  go: 'go', rust: 'rust', c: 'c', cpp: 'c++', 'c++': 'c++', javascript: 'javascript',
  typescript: 'typescript', python: 'python', shell: 'shell', yaml: 'yaml', markdown: 'markdown',
  kotlin: 'kotlin', swift: 'swift', dart: 'dart', ruby: 'ruby', php: 'php', r: 'r', scala: 'scala',
  mermaid: 'mermaid', xml: 'xml', graphql: 'graphql', docker: 'docker', dockerfile: 'docker' };

function mdToBlocks_(md) {
  var lines = md.split('\n'), out = [], para = [], i = 0;
  function flush() {
    if (para.length) { out.push(block_('paragraph', inline_(para.join('\n')))); para = []; }
  }
  while (i < lines.length) {
    var line = lines[i], t = line.trim(), m;
    if (/^(`{3}|~{3})/.test(t)) {
      flush();
      var fence = t.slice(0, 3), lang = t.slice(3).trim().toLowerCase(), code = [];
      i++;
      while (i < lines.length && lines[i].trim().indexOf(fence) !== 0) { code.push(lines[i]); i++; }
      i++;
      out.push({ object: 'block', type: 'code', code: {
        rich_text: rt_(code.join('\n')), language: LANGS[lang] || 'plain text' } });
      continue;
    }
    if (!t) { flush(); i++; continue; }
    if ((m = t.match(/^(#{1,6})\s+(.*)$/))) {
      flush(); out.push(heading_(Math.min(m[1].length, 3), m[2].replace(/#+\s*$/, ''))); i++; continue;
    }
    if (/^([-*_])(\s*\1){2,}$/.test(t)) { flush(); out.push(divider_()); i++; continue; }
    if (/^\|.*\|$/.test(t)) {
      flush();
      var rows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) { rows.push(lines[i].trim()); i++; }
      out.push(table_(rows));
      continue;
    }
    if (/^>/.test(t)) {
      flush();
      var q = [];
      while (i < lines.length && /^>/.test(lines[i].trim())) { q.push(lines[i].trim().replace(/^>\s?/, '')); i++; }
      out.push(block_('quote', inline_(q.join('\n'))));
      continue;
    }
    var item = listItem_(line);
    if (item) {
      flush();
      var b = item.block;
      if (item.indent >= 2 && out.length && out[out.length - 1].listParent) {
        var parent = out[out.length - 1];
        var kids = parent[parent.type].children = parent[parent.type].children || [];
        if (kids.length < 100) kids.push(b);
      } else {
        b.listParent = true;
        out.push(b);
      }
      i++;
      continue;
    }
    para.push(t);
    i++;
  }
  flush();
  out.forEach(function (b) { delete b.listParent; });
  return out;
}

function listItem_(line) {
  var m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?(.*)$/);
  if (!m) return null;
  var indent = m[1].replace(/\t/g, '  ').length;
  var text = m[4], block;
  if (m[3]) {
    block = { object: 'block', type: 'to_do', to_do: { rich_text: inline_(text), checked: /x/i.test(m[3]) } };
  } else if (/\d/.test(m[2])) {
    block = block_('numbered_list_item', inline_(text));
  } else {
    block = block_('bulleted_list_item', inline_(text));
  }
  return { indent: indent, block: block };
}

function table_(rows) {
  var cells = rows.filter(function (r) { return !/^\|[\s:|-]+\|$/.test(r); }).map(function (r) {
    return r.replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim(); });
  });
  var width = Math.max.apply(null, cells.map(function (c) { return c.length; }));
  return { object: 'block', type: 'table', table: {
    table_width: width, has_column_header: rows.length > 1 && /^\|[\s:|-]+\|$/.test(rows[1]), has_row_header: false,
    children: cells.slice(0, 100).map(function (c) {
      var full = [];
      for (var k = 0; k < width; k++) full.push(inline_(c[k] || ''));
      return { object: 'block', type: 'table_row', table_row: { cells: full } };
    }) } };
}

function heading_(level, text) {
  var type = 'heading_' + level;
  return block_(type, inline_(text));
}

function divider_() { return { object: 'block', type: 'divider', divider: {} }; }

function block_(type, richText) {
  var b = { object: 'block', type: type };
  b[type] = { rich_text: richText };
  return b;
}

function para_(parts) {
  return block_('paragraph', parts.map(function (p) {
    var r = { type: 'text', text: { content: p.text.slice(0, 2000) }, annotations: {} };
    if (p.link) r.text.link = { url: p.link };
    if (p.gray) r.annotations.color = 'gray';
    if (p.italic) r.annotations.italic = true;
    return r;
  }));
}

// Inline markdown: **bold**, *italic*, _italic_, `code`, ~~strike~~, [text](url)
function inline_(s) {
  var re = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\s][^*\n]*\*|\b_[^_\n]+_\b)/g;
  var out = [], last = 0, m;
  while ((m = re.exec(s))) {
    if (m.index > last) out = out.concat(rt_(s.slice(last, m.index)));
    var tok = m[0], lm;
    if (/^(\*\*|__)/.test(tok)) out = out.concat(rt_(tok.slice(2, -2), { bold: true }));
    else if (tok[0] === '`') out = out.concat(rt_(tok.slice(1, -1), { code: true }));
    else if (/^~~/.test(tok)) out = out.concat(rt_(tok.slice(2, -2), { strikethrough: true }));
    else if ((lm = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/))) {
      out = out.concat(/^https?:\/\//i.test(lm[2]) ? rt_(lm[1], null, lm[2]) : rt_(lm[1]));
    } else out = out.concat(rt_(tok.slice(1, -1), { italic: true }));
    last = m.index + tok.length;
  }
  if (last < s.length) out = out.concat(rt_(s.slice(last)));
  return out.slice(0, 100);
}

function rt_(text, annotations, link) {
  var out = [];
  text = String(text || '');
  for (var i = 0; i < text.length; i += 2000) {
    var r = { type: 'text', text: { content: text.slice(i, i + 2000) } };
    if (link) r.text.link = { url: link };
    if (annotations) r.annotations = annotations;
    out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------- Notion API

function dbId_() {
  return PropertiesService.getScriptProperties().getProperty('NOTION_DATABASE_ID').replace(/-/g, '');
}

function notion_(method, path, body, allow404) {
  var token = PropertiesService.getScriptProperties().getProperty('NOTION_TOKEN');
  var opts = { method: method, muteHttpExceptions: true, contentType: 'application/json',
    headers: { 'Authorization': 'Bearer ' + token, 'Notion-Version': CFG.NOTION_VERSION } };
  if (body) opts.payload = JSON.stringify(body);
  for (var attempt = 0; attempt < 5; attempt++) {
    Utilities.sleep(CFG.PAUSE_MS);
    var res = UrlFetchApp.fetch('https://api.notion.com/v1' + path, opts);
    var code = res.getResponseCode();
    if (code >= 200 && code < 300) return JSON.parse(res.getContentText() || '{}');
    if (allow404 && (code === 404 || code === 400)) return null;
    if (code === 429 || code >= 500) {
      var wait = Number(res.getHeaders()['Retry-After'] || 0) * 1000 || 1000 * Math.pow(2, attempt);
      Utilities.sleep(Math.min(wait, 30000));
      continue;
    }
    throw new Error('Notion ' + method.toUpperCase() + ' ' + path + ' failed (' + code + '): ' + res.getContentText().slice(0, 500));
  }
  throw new Error('Notion kept refusing ' + path + ' after 5 tries.');
}

// ---------------------------------------------------------------- resume

function scheduleResume_() {
  var t = ScriptApp.newTrigger('sync').timeBased().after(60 * 1000).create();
  PropertiesService.getScriptProperties().setProperty('RESUME_TRIGGER_ID', t.getUniqueId());
}

function clearResumeTrigger_() {
  var p = PropertiesService.getScriptProperties();
  var id = p.getProperty('RESUME_TRIGGER_ID');
  if (!id) return;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getUniqueId() === id) ScriptApp.deleteTrigger(t);
  });
  p.deleteProperty('RESUME_TRIGGER_ID');
}
