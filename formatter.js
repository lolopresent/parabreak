// Parabreak formatter: pure text transform, no ST dependencies.

const QUOTE_PAIRS = {
    double: [['"', '"'], ['\u201C', '\u201D']],
    corner: [['\u300C', '\u300D'], ['\u300E', '\u300F']],
    single: [['\u2018', '\u2019'], ["'", "'"]],
};

const P_OPEN = '\uE000';
const P_CLOSE = '\uE001';
const TOKEN_RE = /\uE000(\d+)\uE001/g;
const ABBREV_RE = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|vs|etc|e\.g|i\.e|No)\.$/i;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
// A quote in the middle of a sentence is not cut out of it.
// Before the quote: did the narration finish its sentence? (\uE001 = a protected piece)
const SENTENCE_DONE_RE = /[.!?\u2026~\u2014\u3002\uFF01\uFF1F\uE001][)\]"'\u201D\u2019\u300D\u300F\uFF09]*$/;
// After the quote: "가자." 하고 말했다 / "Go!" he said
const GOES_ON_RE = /^(?:[a-z]|[,，、]|하고|하며|하면서|하자|하던|하는 (?:말|소리|목소리|대답|물음|외침|생각)|라고|라며|라면서|라는|라던|이라[고는며던면]|[고며는란]\s|했[다고지으는])/;

export const DEFAULT_FORMAT_OPTIONS = {
    dialogue: true,          // put dialogue on its own line
    dialogueGap: 'para',     // 'para' (blank line) | 'line' (single newline)
    maxChars: 400,           // split only narration paragraphs longer than this (chars), 0 = off
    sentencePerLine: false,  // each narration sentence on its own line
    join: false,             // put chopped-up narration (one short sentence per paragraph) back together
    tidy: false,             // repair symbols and spacing: the only option that changes characters
    quotes: { double: true, corner: true, single: false },
};

export function formatText(input, userOpts = {}) {
    let out = formatOnce(input, userOpts);
    // Joining and splitting can each make room for the other. Settle here, so formatting twice changes nothing.
    if (userOpts.join || userOpts.tidy) {
        for (let guard = 0; guard < 6; guard++) {
            const next = formatOnce(out, userOpts);
            if (next === out) break;
            out = next;
        }
    }
    return out;
}

function formatOnce(input, userOpts) {
    if (typeof input !== 'string' || !input.trim()) return input;
    const opts = { ...DEFAULT_FORMAT_OPTIONS, ...userOpts, quotes: { ...DEFAULT_FORMAT_OPTIONS.quotes, ...(userOpts.quotes || {}) } };

    const store = [];
    const protect = (s) => {
        store.push(s);
        return P_OPEN + (store.length - 1) + P_CLOSE;
    };

    let text = input.replace(/\r\n?/g, '\n');

    // 1. Protect things that must never be touched.
    text = text
        .replace(/^([ \t]*)(```|~~~)[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*$/gm, (m) => protect(m))
        .replace(/<!--[\s\S]*?-->/g, (m) => protect(m))
        .replace(/\{\{[\s\S]*?\}\}/g, (m) => protect(m));
    text = protectHtml(text, protect);
    text = text
        .replace(/<\/?[A-Za-z][^<>]*>/g, (m) => protect(m))
        .replace(/`[^`\n]+`/g, (m) => protect(m));

    const isBlockToken = (line) => {
        TOKEN_RE.lastIndex = 0;
        let m;
        while ((m = TOKEN_RE.exec(line))) {
            if (store[Number(m[1])].includes('\n')) return true;
        }
        return false;
    };

    if (opts.tidy) text = tidyText(text);

    // 2. Build a flat item list: { text, kind } with separators between items.
    const items = [];
    const seps = []; // seps[i] = separator before items[i] (i > 0)
    let pendingSep = null;
    const push = (textPart, kind, sepBefore) => {
        if (items.length) seps.push(stronger(pendingSep, sepBefore));
        items.push({ text: textPart, kind });
        pendingSep = null;
    };

    const isKeep = (line) => {
        const raw = line.replace(TOKEN_RE, (_, n) => store[Number(n)]);
        const tagLine = /^\s*</.test(raw) && !looksProse(raw); // e.g. <div class="row">HP: 10</div>
        return tagLine || (!/^\s*</.test(raw) && isKeepLine(raw)) || isBlockToken(line) || /^( {2,}|\t)\S/.test(line);
    };
    let lines = text.split('\n');
    if (opts.join && !opts.sentencePerLine) lines = joinChopped(lines, opts, isKeep);
    let blankRun = false;
    for (const rawLine of lines) {
        const line = rawLine.replace(/[ \t]+$/, '');
        if (!line.trim()) {
            blankRun = true;
            continue;
        }
        const lineSep = blankRun ? 'para' : 'line';
        blankRun = false;

        if (isKeep(line)) {
            push(line, 'keep', lineSep);
            continue;
        }

        const indent = line.match(/^\s*/)[0];
        const pieces = splitProseLine(line.trim(), opts, protect);
        pieces.forEach((p, idx) => {
            push((idx === 0 ? indent : '') + p.text, p.kind, idx === 0 ? lineSep : p.sep);
        });
    }

    // 3. Dialogue neighbours get at least the dialogue gap.
    if (opts.dialogue) {
        for (let i = 1; i < items.length; i++) {
            const a = items[i - 1];
            const b = items[i];
            if (a.kind === 'keep' || b.kind === 'keep') continue;
            if (a.kind === 'dlg' || b.kind === 'dlg') {
                seps[i - 1] = stronger(seps[i - 1], opts.dialogueGap);
            }
        }
    }

    // 4. Join and restore protected tokens.
    let out = '';
    items.forEach((it, i) => {
        if (i > 0) out += seps[i - 1] === 'para' ? '\n\n' : seps[i - 1] === 'line' ? '\n' : ' ';
        out += it.text;
    });

    // Restore repeatedly (inline quote tokens may wrap other tokens).
    for (let guard = 0; guard < 5 && out.includes(P_OPEN); guard++) {
        out = out.replace(TOKEN_RE, (_, n) => store[Number(n)]);
    }
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

const ANY_QUOTE_RE = /["\u201C\u201D\u300C\u300D\u300E\u300F]/;

/** Neighbouring paragraphs that are only one or two short sentences become one paragraph. */
function joinChopped(lines, opts, isKeep) {
    const limit = Math.min(250, opts.maxChars > 0 ? opts.maxChars : 250);
    // Data ("HP: 10"), titles without a full stop, dialogue and lines with tags are left as they are.
    const chopped = (line) => {
        const t = line.trim();
        return t.length <= 90 && !t.includes(P_OPEN) && !ANY_QUOTE_RE.test(t) && !/^['\u2018]/.test(t)
            && !KV_LINE.test(t) && SENTENCE_DONE_RE.test(t.replace(/[*_]+$/, '')) && !isKeep(line) && splitSentences(t).length <= 2;
    };
    const out = [];
    let run = -1; // index in `out` of the paragraph being filled
    let blanks = [];
    for (const line of lines) {
        if (!line.trim()) {
            blanks.push(line);
            continue;
        }
        const ok = chopped(line);
        if (ok && run >= 0 && out[run].length + 1 + line.trim().length <= limit) {
            const glue = /[\u3002\uFF01\uFF1F]$/.test(out[run]) ? '' : ' ';
            out[run] += glue + line.trim();
            blanks = [];
            continue;
        }
        out.push(...blanks, line.replace(/[ \t]+$/, ''));
        blanks = [];
        run = ok ? out.length - 1 : -1;
    }
    return [...out, ...blanks];
}

/** Doubled punctuation, stray spaces and emphasis marks that have no partner. */
function tidyText(text) {
    return text.split(/(\n[ \t]*\n)/).map((block) => {
        if (!block.trim() || block.split('\n').some((l) => isKeepLine(l) || /^( {2,}|\t)\S/.test(l))) return block;
        const b = block
            .replace(/\u2026{2,}/g, '\u2026')
            .replace(/\.{4,}/g, '...')
            .replace(/([!\uFF01])\1{2,}/g, '$1$1')
            .replace(/([?\uFF1F])\1{2,}/g, '$1$1')
            .replace(/~{3,}/g, '~')
            .replace(/(\S) {2,}(?=\S)/g, '$1 ')
            .replace(/([\p{L}\p{N}]) +(?=[,.!?](?:\s|$))/gu, '$1');
        return dropLoneMark(dropLoneMark(b, /(?<![\\*])\*\*(?!\*)/g), /(?<![\\*])\*(?!\*)/g);
    }).join('');
}

function dropLoneMark(text, re) {
    const marks = [...text.matchAll(re)].filter((m) => {
        const before = text[m.index - 1] ?? ' ';
        const after = text[m.index + m[0].length] ?? ' ';
        return !(/\s/.test(before) && /\s/.test(after)); // "5 * 3"
    });
    if (marks.length % 2 === 0) return text;
    const last = marks[marks.length - 1];
    return text.slice(0, last.index) + text.slice(last.index + last[0].length);
}

const HTML_TAGS = new Set(('a abbr address article aside audio b bdi bdo blockquote body button canvas caption center cite code col colgroup data dd del details dfn dialog div dl dt em fieldset figcaption figure font footer form h1 h2 h3 h4 h5 h6 head header hgroup html i iframe ins kbd label legend li main mark marquee menu meter nav noscript object ol optgroup option output p picture pre progress q rp rt ruby s samp script section select small span strike strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr tt u ul var video').split(' '));
const VOID_TAGS = new Set(['br', 'img', 'hr', 'input', 'meta', 'link', 'source', 'wbr', 'area', 'base', 'col', 'embed', 'track', 'param']);
const BLOCK_TAGS = new Set(['div', 'details', 'table', 'section', 'article', 'aside', 'body', 'html', 'head', 'style', 'script', 'ul', 'ol', 'dl', 'pre', 'blockquote', 'form', 'fieldset', 'header', 'footer', 'main', 'nav', 'figure', 'svg', 'center', 'thead', 'tbody', 'tr']);

// Protect every outermost HTML element (nesting-aware). An unclosed block tag protects to the end.
// Elements whose inside is never prose: always kept as one piece.
const OPAQUE_TAGS = new Set(['style', 'script', 'svg', 'table', 'pre', 'code', 'textarea', 'select', 'iframe', 'template', 'head', 'title', 'canvas', 'video', 'audio', 'object', 'noscript', 'form', 'button', 'ul', 'ol', 'dl', 'math']);
const KV_LINE = /^\s*[^\s:\uFF1A<>]{1,20}\s*[:\uFF1A]\s*\S/;

const INLINE_TAGS = new Set(['b', 'i', 'em', 'strong', 'span', 'font', 'u', 's', 'strike', 'small', 'big', 'mark', 'a', 'q', 'sup', 'sub', 'ruby', 'del', 'ins', 'kbd', 'abbr', 'cite', 'tt', 'var', 'samp', 'label']);

// Story wrappers have long sentences; status cards have short lines.
function looksProse(inner) {
    return inner.split('\n').some((line) => {
        const t = line.replace(/<[^<>]*>/g, '').trim();
        return t.length >= 50 && /[.!?\u3002\uFF01\uFF1F]/.test(t);
    });
}

// Status-like blocks ("이름: 홍길동", "HP: 100") are data, not prose.
function looksStructured(inner) {
    let kv = 0;
    for (const line of inner.split('\n')) if (KV_LINE.test(line.replace(/<[^<>]*>/g, ''))) kv++;
    return kv >= 2;
}

// Protect opaque, structured or short elements (nesting-aware). Wrappers around long prose
// (<div class="story">, <content>, <p>) stay open so the prose inside gets formatted.
function protectHtml(text, protect) {
    const tagRe = /<(\/?)([A-Za-z][\w:-]*)\b[^<>]*?(\/?)>/g;
    const stack = [];
    let spans = [];
    let m;
    while ((m = tagRe.exec(text))) {
        const [, closing, rawName, selfClose] = m;
        const name = rawName.toLowerCase();
        if (VOID_TAGS.has(name) || selfClose) continue;
        if (!closing) {
            stack.push({ name, start: m.index, innerStart: tagRe.lastIndex });
            if (name === 'style' || name === 'script') {
                const end = text.toLowerCase().indexOf(`</${name}`, tagRe.lastIndex);
                if (end >= 0) tagRe.lastIndex = end;
            }
            continue;
        }
        const idx = stack.map((t) => t.name).lastIndexOf(name);
        if (idx < 0) continue; // stray close tag
        const opener = stack[idx];
        stack.length = idx;
        const inner = text.slice(opener.innerStart, m.index);
        const inlineOneLine = INLINE_TAGS.has(name) && !inner.includes('\n');
        if (OPAQUE_TAGS.has(name) || inlineOneLine || looksStructured(inner) || (!INLINE_TAGS.has(name) && !looksProse(inner))) {
            const a = opener.start;
            const b = tagRe.lastIndex;
            spans = spans.filter(([x, y]) => x < a || y > b); // drop spans inside this one
            spans.push([a, b]);
        }
    }
    // An unclosed opaque element protects everything after it.
    const open = stack.find((t) => {
        if (INLINE_TAGS.has(t.name)) return false;
        const rest = text.slice(t.innerStart);
        return OPAQUE_TAGS.has(t.name) || looksStructured(rest) || !looksProse(rest);
    });
    if (open) {
        spans = spans.filter(([, y]) => y <= open.start);
        spans.push([open.start, text.length]);
    }
    spans.sort((x, y) => x[0] - y[0]);
    let out = '';
    let pos = 0;
    for (const [a, b] of spans) {
        if (a < pos) continue;
        out += text.slice(pos, a) + protect(text.slice(a, b));
        pos = b;
    }
    return out + text.slice(pos);
}

function stronger(a, b) {
    const rank = { space: 0, line: 1, para: 2 };
    if (!a) return b;
    if (!b) return a;
    return rank[a] >= rank[b] ? a : b;
}

function isKeepLine(line) {
    const t = line.trim();
    return /^(#{1,6}\s|>|[-+]\s|\*\s|\d+[.)]\s|\||[-*_]{3,}\s*$|\[|\{|<|!\[)/.test(t);
}

// Split one prose line into narration / dialogue pieces.
function splitProseLine(line, opts, protect) {
    const pairs = [];
    for (const key of Object.keys(QUOTE_PAIRS)) {
        if (opts.quotes[key]) pairs.push(...QUOTE_PAIRS[key]);
    }

    // Find quote spans.
    const segs = []; // { kind: 'narr'|'dlg', text, attachNext }
    let narrBuf = '';
    let i = 0;
    while (i < line.length) {
        const ch = line[i];
        const pair = pairs.find(([o]) => o === ch);
        if (pair) {
            const close = line.indexOf(pair[1], i + 1);
            if (close > i + 1) {
                const span = line.slice(i, close + 1);
                const before = line.slice(0, i).replace(/[*_~]+$/, '').slice(-1);
                const after = line.slice(close + 1).replace(/^[*_~]+/, '').charAt(0);
                const inner0 = span.slice(1, -1).trim();
                const isSentence = /[.!?\u2026~\u3002\uFF01\uFF1F\u2014-]$/.test(inner0);
                // "사랑"이라는 / "가자"라고 → part of the sentence. "가자."그는 (no space) → still dialogue.
                const quotative = after && /^[라하고며는이를을와과란도만의냐]/.test(after);
                const glued = (before && WORD_CHAR_RE.test(before)) || (after && WORD_CHAR_RE.test(after));
                const inline = glued && (!isSentence || quotative);
                const lead = narrBuf.replace(/[\s*_]+$/, '');
                const midSentence = lead.trim() !== '' && !SENTENCE_DONE_RE.test(lead);
                if (inline || midSentence || !opts.dialogue) {
                    narrBuf += protect(span); // keep inside narration, shield from sentence split
                } else {
                    if (narrBuf.trim()) segs.push({ kind: 'narr', text: narrBuf.trim() });
                    narrBuf = '';
                    const inner = span.slice(1, -1).trim();
                    segs.push({ kind: 'dlg', text: span, attachNext: /[,，、]$/.test(inner) || GOES_ON_RE.test(line.slice(close + 1).replace(/^[\s*_]+/, '')) });
                }
                i = close + 1;
                continue;
            }
        }
        narrBuf += ch;
        i++;
    }
    if (narrBuf.trim()) segs.push({ kind: 'narr', text: narrBuf.trim() });

    // Glue emphasis markers that ended up alone (e.g. "*" next to a quote).
    const merged = [];
    for (const s of segs) {
        if (s.kind === 'narr' && /^[*_~]+$/.test(s.text) && merged.length) {
            merged[merged.length - 1].text += s.text;
        } else merged.push(s);
    }

    // Expand narration into sentence groups.
    const out = [];
    for (let k = 0; k < merged.length; k++) {
        const s = merged[k];
        const prev = merged[k - 1];
        const firstSep = !prev ? 'para' : prev.attachNext ? 'space' : opts.dialogueGap;
        if (s.kind === 'dlg') {
            out.push({ kind: 'dlg', text: s.text, sep: firstSep, attachNext: s.attachNext });
            continue;
        }
        const sentences = splitSentences(s.text);
        const breaks = paragraphBreaks(sentences, opts.maxChars);
        sentences.forEach((sent, idx) => {
            let sep;
            if (idx === 0) sep = firstSep;
            else if (breaks.has(idx)) sep = 'para';
            else sep = opts.sentencePerLine ? 'line' : 'space';
            out.push({ kind: 'narr', text: sent.text, sep, gap: idx === 0 ? ' ' : sent.gap });
        });
    }

    // Separators that stay on the same line merge back into one piece.
    const joined = [];
    for (const p of out) {
        const last = joined[joined.length - 1];
        if (last && p.sep === 'space') {
            last.text += (p.gap ?? ' ') + p.text;
            last.attachNext = p.attachNext;
            if (p.kind === 'dlg') last.kind = 'dlg';
        } else joined.push({ ...p });
    }
    return fixEmphasis(joined);
}

// Where to start new paragraphs: only when the run is longer than maxChars,
// cut into even-sized chunks that each stay within maxChars.
function paragraphBreaks(sentences, maxChars) {
    const breaks = new Set();
    const total = sentences.reduce((n, x) => n + x.text.length, 0);
    if (!(maxChars > 0) || total <= maxChars || sentences.length < 2) return breaks;
    const target = total / Math.ceil(total / maxChars);
    let cur = 0;
    sentences.forEach((sent, idx) => {
        const len = sent.text.length;
        const remaining = sentences.slice(idx).reduce((n, x) => n + x.text.length, 0);
        if (idx > 0 && cur > 0 && (cur + len > maxChars || cur >= target) && remaining >= target * 0.35) {
            breaks.add(idx);
            cur = 0;
        }
        cur += len;
    });
    return breaks;
}

const CJK_END = /[\u3002\uFF01\uFF1F]/;

// Returns [{ text, gap }] where gap is the whitespace that preceded the sentence in the source.
function splitSentences(text) {
    const result = [];
    const re = /[.!?\u3002\uFF01\uFF1F]+[)\]\u300D\u300F\u201D\u2019"'*_~\uFF09]*/g;
    let start = 0;
    let gap = '';
    let m;
    while ((m = re.exec(text))) {
        const punct = m[0].match(/^[.!?\u3002\uFF01\uFF1F]+/)[0];
        const end = m.index + m[0].length;
        const rest = text.slice(end);
        const ws = rest.match(/^\s*/)[0];
        const next = rest.charAt(ws.length);
        if (!next) break; // end of text
        if (CJK_END.test(punct)) {
            // Chinese / Japanese: no space needed after 。！？
        } else {
            if (!ws) continue;
            if (/^\.{2,}$/.test(punct)) continue; // ellipsis
            if (punct === '.' && ABBREV_RE.test(text.slice(start, end))) continue;
            if (/[a-z]/.test(next)) continue; // English mid-sentence
        }
        result.push({ text: text.slice(start, end).trim(), gap });
        gap = ws ? ' ' : '';
        start = end + ws.length;
        re.lastIndex = start;
    }
    const restText = text.slice(start).trim();
    if (restText) result.push({ text: restText, gap });
    return result;
}

// Close and reopen *italic* / **bold** spans that a split cut through.
function fixEmphasis(pieces) {
    const all = pieces.map((p) => p.text).join(' ').replace(/\\\*/g, '');
    const boldCount = (all.match(/\*\*/g) || []).length;
    const italCount = (all.replace(/\*\*/g, '').match(/\*/g) || []).length;
    if (pieces.length < 2 || boldCount % 2 || italCount % 2) return pieces; // unbalanced: leave alone
    let bold = false;
    let ital = false;
    for (const p of pieces) {
        let prefix = (bold ? '**' : '') + (ital ? '*' : '');
        const tokens = p.text.match(/\\\*|\*\*|\*/g) || [];
        for (const t of tokens) {
            if (t === '**') bold = !bold;
            else if (t === '*') ital = !ital;
        }
        const suffix = (ital ? '*' : '') + (bold ? '**' : '');
        p.text = prefix + p.text + suffix;
    }
    return pieces;
}

/** Why a text was left unchanged (for the UI). */
export function explainUnchanged(input) {
    const text = String(input ?? '');
    if (!text.trim()) return '빈 메시지예요.';
    const store = [];
    let t = text.replace(/\r\n?/g, '\n')
        .replace(/^([ \t]*)(```|~~~)[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*$/gm, (m) => (store.push(m), ''))
        .replace(/<!--[\s\S]*?-->/g, '');
    t = protectHtml(t, (m) => (store.push(m), ''));
    const prose = t.replace(/<[^<>]*>/g, '').trim();
    if (prose.length < text.trim().length * 0.2) {
        return '대부분이 HTML·코드 블록이라 건드리지 않았어요.';
    }
    const lines = prose.split('\n').filter((l) => l.trim());
    if (lines.length && lines.every((l) => isKeepLine(l))) {
        return '목록·제목·[ ]로 시작하는 줄만 있어서 건드리지 않았어요.';
    }
    return '이미 정리돼 있거나 나눌 곳이 없어요.';
}
