import { formatText, explainUnchanged, DEFAULT_FORMAT_OPTIONS } from './formatter.js';
import { makeRecord, recordMatches, recordOriginal } from './undo.js';

let getStringHash = null;
import('../../../utils.js').then((m) => { getStringHash = m.getStringHash ?? null; }).catch(() => {});

let saveLater = null; // SillyTavern's own delayed save: dropped when a normal save comes first
import('../../../../script.js').then((m) => { saveLater = m.saveChatDebounced ?? null; }).catch(() => {});

const MODULE = 'parabreak';
const VERSION = '1.4.1';
const LOG = '[parabreak]';

const DEFAULTS = {
    auto: true,
    applyUser: false,
    dialogue: DEFAULT_FORMAT_OPTIONS.dialogue,
    dialogueGap: DEFAULT_FORMAT_OPTIONS.dialogueGap,
    paraLength: 3, // index into PARA_LEVELS
    sentencePerLine: DEFAULT_FORMAT_OPTIONS.sentencePerLine,
    join: true,
    tidy: false,
    viewOnly: false,
    quoteDouble: true,
    quoteCorner: true,
    quoteSingle: false,
    bulkRange: '50',
    htmlBreaks: true,
};

const SAMPLE = '주인은 닦던 찻잔을 내려놓고 벽에 걸린 시계를 힐끗 보았다. "아직 열려 있나요?" "그럼요. 창가 자리에 앉으세요." 손님은 젖은 우산을 접어 문 옆에 세워 두었다. 창밖으로는 비가 가늘게 내리고 있었고, 골목 끝 가로등이 하나둘 켜지는 중이었다. 그는 "금방 그치겠네." 하고 중얼거렸다.';

// One tap sets these together. `null` in the panel = settings the user mixed on their own.
const STYLES = {
    novel: { name: '소설처럼', desc: '끊긴 글은 잇고 긴 글은 나눠요', set: { dialogue: true, dialogueGap: 'para', join: true, paraLength: 3, sentencePerLine: false } },
    chat: { name: '채팅처럼', desc: '대사도 서술도 짧게 나눠요', set: { dialogue: true, dialogueGap: 'para', join: false, paraLength: 1, sentencePerLine: false } },
    minimal: { name: '최소한만', desc: '끊긴 글은 잇고 대사만 따로 둬요', set: { dialogue: true, dialogueGap: 'para', join: true, paraLength: 0, sentencePerLine: false } },
};
const styleOf = (s) => Object.keys(STYLES).find((k) => Object.entries(STYLES[k].set).every(([key, v]) => s[key] === v)) ?? null;

// Settings a character can have of its own. The rest is shared.
const PER_CHAR = ['auto', 'dialogue', 'dialogueGap', 'paraLength', 'sentencePerLine', 'join', 'tidy', 'quoteDouble', 'quoteCorner', 'quoteSingle'];

const PARA_LEVELS = [
    { chars: 0, label: '안 나눔' },
    { chars: 150, label: '짧게' },
    { chars: 250, label: '보통' },
    { chars: 400, label: '길게' },
    { chars: 600, label: '아주 길게' },
];

const ctx = () => SillyTavern.getContext();

function settings() {
    const { extensionSettings } = ctx();
    if (!extensionSettings[MODULE]) extensionSettings[MODULE] = structuredClone(DEFAULTS);
    const s = extensionSettings[MODULE];
    if (!Object.hasOwn(s, 'join')) s.join = false; // from before 1.4: keep what the user is used to
    s.perChar ??= {};
    if (!s.minimalJoins) { // 1.4.1: 최소한만 also joins chopped paragraphs. Carry over those who had picked it.
        s.minimalJoins = true;
        for (const o of [s, ...Object.values(s.perChar)]) if (styleOf({ ...o, join: true }) === 'minimal') o.join = true;
    }
    for (const k of Object.keys(DEFAULTS)) if (!Object.hasOwn(s, k)) s[k] = DEFAULTS[k];
    return s;
}

/** Who the open chat is with: { key, name }, or null when no chat is open. */
function who() {
    const c = ctx();
    if (c.groupId) return { key: `group:${c.groupId}`, name: c.groups?.find((g) => g.id === c.groupId)?.name || '이 그룹' };
    const ch = c.characters?.[c.characterId];
    return ch?.avatar ? { key: ch.avatar, name: ch.name || '이 캐릭터' } : null;
}

/** Settings as they apply to the open chat. */
function active() {
    const s = settings();
    const own = s.perChar[who()?.key];
    return own ? { ...s, ...own } : s;
}

function setOption(key, value) {
    const s = settings();
    const own = PER_CHAR.includes(key) ? s.perChar[who()?.key] : null;
    (own ?? s)[key] = value;
}

function formatOptions() {
    const s = active();
    return {
        dialogue: s.dialogue,
        dialogueGap: s.dialogueGap,
        maxChars: PARA_LEVELS[Number(s.paraLength)]?.chars ?? 400,
        sentencePerLine: s.sentencePerLine,
        join: s.join,
        tidy: s.tidy,
        quotes: { double: s.quoteDouble, corner: s.quoteCorner, single: s.quoteSingle },
    };
}

// ---------- message operations ----------

const OFF = `${MODULE}_off`; // set when the user undid this message: leave it alone

function eligibleBase(msg) {
    if (!msg || msg.is_system || typeof msg.mes !== 'string') return false;
    if (msg.is_user && !settings().applyUser) return false;
    return true;
}

/** For automatic work: also respects a manual undo on that message. */
function eligible(msg) {
    return eligibleBase(msg) && !msg.extra?.[OFF];
}

function writeMessage(id, msg, text) {
    // Interpres stamps its translation with a hash of the source. Only whitespace changed,
    // so move the stamp along — otherwise it would pay for a fresh translation.
    if (getStringHash && msg.extra) {
        const oldHash = getStringHash(String(msg.mes ?? ''));
        const newHash = getStringHash(text);
        if (msg.extra.interpres_src === oldHash) msg.extra.interpres_src = newHash;
        if (msg.extra.interpres_code?.h === oldHash) msg.extra.interpres_code.h = newHash;
    }
    msg.mes = text;
    if (Array.isArray(msg.swipes) && typeof msg.swipe_id === 'number' && msg.swipes[msg.swipe_id] !== undefined) {
        msg.swipes[msg.swipe_id] = text;
    }
}

/** Translation extensions show extra.display_text instead of mes: format that too. */
const DKEY = `${MODULE}_display`;
function formatDisplayText(msg) {
    const shown = msg.extra?.display_text;
    if (typeof shown !== 'string') return false;
    const out = formatText(shown, formatOptions());
    if (out === shown) return false;
    const prev = msg.extra[DKEY];
    const orig = prev && recordMatches(prev, shown, { prefix: true }) ? recordOriginal(prev, shown) : shown;
    msg.extra.display_text = out;
    msg.extra[DKEY] = makeRecord(orig, out);
    return true;
}

/** Format one message. Returns true if the text changed. */
function applyTo(id) {
    const { chat } = ctx();
    const msg = chat[id];
    if (!msg || msg.is_system || typeof msg.mes !== 'string') return false;

    if (msg.extra?.[OFF]) delete msg.extra[OFF]; // explicit apply re-enables
    const current = msg.mes;
    const out = formatText(current, formatOptions());
    if (out === current) return formatDisplayText(msg);

    // Keep the pre-format text for undo. After /continue the old output is a prefix.
    const prev = msg.extra?.[MODULE];
    const orig = prev && recordMatches(prev, current, { prefix: true }) ? recordOriginal(prev, current) : current;
    msg.extra = msg.extra || {};
    msg.extra[MODULE] = makeRecord(orig, out);
    writeMessage(id, msg, out);
    formatDisplayText(msg);
    return true;
}

/** Restore one message (and its translation). Returns true if anything was restored. */
function restore(id) {
    const msg = ctx().chat[id];
    if (!msg?.extra) return false;
    let done = false;
    const saved = msg.extra[MODULE];
    if (saved && recordMatches(saved, msg.mes)) {
        writeMessage(id, msg, recordOriginal(saved, msg.mes));
        done = true;
    }
    delete msg.extra[MODULE];
    const d = msg.extra[DKEY];
    if (d && recordMatches(d, msg.extra.display_text)) {
        msg.extra.display_text = recordOriginal(d, msg.extra.display_text);
        done = true;
    }
    delete msg.extra[DKEY];
    delete msg.extra[VIEW];
    if (done) msg.extra[OFF] = true;
    return done;
}

function canRestore(id, chat = ctx().chat) {
    const msg = chat[id];
    const saved = msg?.extra?.[MODULE];
    const d = msg?.extra?.[DKEY];
    return recordMatches(saved, msg?.mes) || recordMatches(d, msg?.extra?.display_text);
}

/** Is this message formatted now, in either way? Then the button offers to undo it. */
function canUndo(id, chat = ctx().chat) {
    if (canRestore(id, chat)) return true;
    return settings().viewOnly && !!chat[id] && wantsView(chat[id]);
}

function rerender(id, msg) {
    const c = ctx();
    if (typeof c.updateMessageBlock === 'function') {
        c.updateMessageBlock(id, msg);
        return;
    }
    // Older ST: render the text ourselves.
    const el = document.querySelector(`#chat .mes[mesid="${id}"] .mes_text`);
    if (el && typeof c.messageFormatting === 'function') {
        el.innerHTML = c.messageFormatting(msg.extra?.display_text ?? msg.mes, msg.name, msg.is_system, msg.is_user, id);
    }
}

/** `soon`: SillyTavern saves the chat itself right after a reply, so do not upload the whole chat twice. */
async function refresh(ids, soon = false) {
    const c = ctx();
    for (const id of ids) {
        if (document.querySelector(`#chat .mes[mesid="${id}"]`)) rerender(id, c.chat[id]);
    }
    if (ids.length) {
        if (soon && saveLater) saveLater();
        else await (c.saveChat ?? c.saveChatConditional)?.();
    }
    syncButtons(ids);
}

let lastError = 0;
function reportError(err) {
    console.error(LOG, err);
    if (Date.now() - lastError > 10000) {
        lastError = Date.now();
        toastr.error(String(err?.message ?? err), '문단 정리 오류');
    }
}

let busy = false;
const pending = new Set();

// Before render: fix the stored text so the first paint is already formatted.
function onReceived(id) {
    if (!active().auto || settings().viewOnly) return;
    id = Number(id);
    try {
        if (eligible(ctx().chat[id]) && applyTo(id)) pending.add(id);
    } catch (err) {
        reportError(err);
    }
}

// After render (also after streaming): make sure the screen shows the formatted text.
async function onRendered(id) {
    id = Number(id);
    if (settings().viewOnly) return void paintView([id]);
    if (!active().auto) return;
    if (!eligible(ctx().chat[id])) return;
    try {
        const changed = applyTo(id) || pending.has(id);
        pending.delete(id);
        if (changed) await refresh([id], true);
    } catch (err) {
        reportError(err);
    }
}

// Translators that finish later (or a user edit): format the shown translation.
async function onUpdated(id) {
    id = Number(id);
    if (settings().viewOnly) return void paintView([id]);
    if (!active().auto || busy) return;
    const msg = ctx().chat[id];
    if (!eligible(msg)) return;
    try {
        if (formatDisplayText(msg)) await refresh([id]);
    } catch (err) {
        reportError(err);
    }
}

// Some translators (Interpres 🔄, code-block picks) redraw a message without any event.
// Watch the chat and format the shown translation when that happens.
// Inside raw HTML (<div class="story">…</div>) ST applies no markdown, so the browser
// folds every newline into a space. Show the line breaks of long prose there.
const NO_BREAK_FIX = 'pre, code, style, script, textarea, svg, table, iframe, .parabreak-skip';
function looksProseText(text) {
    return text.split('\n').some((l) => l.trim().length >= 50 && /[.!?\u3002\uFF01\uFF1F]/.test(l));
}
const BLOCK_EL = /^(DIV|P|UL|OL|LI|TABLE|H[1-6]|BLOCKQUOTE|PRE|HR|DETAILS|SUMMARY|SECTION|ARTICLE|HEADER|FOOTER|ASIDE|NAV|FIGURE|STYLE|SCRIPT|IFRAME|BR)$/;
// A whitespace-only gap counts only between inline things ("대사"</q>\n\n<q>"대사").
function isInlineSide(node) {
    if (!node) return false;
    if (node.nodeType === 3) return true;
    return node.nodeType === 1 && !BLOCK_EL.test(node.tagName);
}

function fixHtmlBreaks(root) {
    if (!root) return 0;
    let fixed = 0;
    // Group newline-carrying text nodes by their parent element, then judge each parent as a whole.
    const byParent = new Map();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const n = walker.currentNode;
        const p = n.parentElement;
        if (!p || p === root || !n.nodeValue.includes('\n')) continue;
        if (!/\S/.test(n.nodeValue) && !(isInlineSide(n.previousSibling) && isInlineSide(n.nextSibling))) continue; // gap between blocks
        if (p.closest(NO_BREAK_FIX)) continue;
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(n);
    }
    for (const [p, nodes] of byParent) {
        if (!looksProseText(p.textContent)) continue;
        for (const n of nodes) {
            let t = n.nodeValue;
            if (!n.previousSibling) t = t.replace(/^\s*\n/, '');
            if (!n.nextSibling) t = t.replace(/\n\s*$/, '');
            if (!t.includes('\n')) {
                if (t !== n.nodeValue) n.nodeValue = t;
                continue;
            }
            const frag = document.createDocumentFragment();
            const lines = t.split('\n');
            lines.forEach((part, i) => {
                if (/^\s*([*_-])\1{2,}\s*$/.test(part)) {
                    frag.appendChild(document.createElement('hr')); // *** / --- divider
                    return;
                }
                const prevHr = i > 0 && /^\s*([*_-])\1{2,}\s*$/.test(lines[i - 1]);
                if (i > 0 && !prevHr) frag.appendChild(document.createElement('br'));
                if (part) appendInlineMarkdown(frag, part);
            });
            n.replaceWith(frag);
            fixed++;
        }
    }
    return fixed;
}

// **bold** and *italic* inside raw HTML, which ST leaves as plain asterisks.
function appendInlineMarkdown(parent, text) {
    const re = /\*\*([^*\n]+?)\*\*|\*([^*\n]+?)\*/g;
    let pos = 0;
    let m;
    while ((m = re.exec(text))) {
        if (m.index > pos) parent.appendChild(document.createTextNode(text.slice(pos, m.index)));
        const el = document.createElement(m[1] !== undefined ? 'strong' : 'em');
        el.textContent = m[1] ?? m[2];
        parent.appendChild(el);
        pos = re.lastIndex;
    }
    if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)));
}

const watchQueue = new Set();
let watchTimer = null;
function watchChat() {
    const chatEl = document.getElementById('chat');
    if (!chatEl || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver((records) => {
        const st = active();
        if (!st.auto && !st.htmlBreaks && !st.viewOnly) return;
        const touched = new Set();
        for (const r of records) {
            const own = r.target?.closest?.('.mes');
            if (own && r.target.closest('.mes_text')) touched.add(own);
            for (const node of r.addedNodes) {
                if (node.nodeType !== 1) continue;
                if (node.matches?.('.mes')) touched.add(node);
                node.querySelectorAll?.('.mes').forEach((el) => touched.add(el));
            }
        }
        for (const mes of touched) {
            if (st.htmlBreaks) fixHtmlBreaks(mes.querySelector('.mes_text'));
            const id = Number(mes.getAttribute('mesid'));
            if ((st.auto || st.viewOnly) && !Number.isNaN(id) && !(st.viewOnly && isPainted(mes, id))) watchQueue.add(id);
        }
        if (watchQueue.size && !watchTimer) {
            watchTimer = setTimeout(async () => {
                watchTimer = null;
                const ids = [...watchQueue];
                watchQueue.clear();
                if (busy) return;
                if (settings().viewOnly) return void paintView(ids);
                const { chat } = ctx();
                const changed = ids.filter((id) => {
                    const msg = chat[id];
                    if (!eligible(msg) || /<body[\s>]/i.test(msg.extra?.display_text ?? '')) return false;
                    return formatDisplayText(msg);
                });
                if (changed.length) {
                    busy = true;
                    try {
                        await refresh(changed);
                    } catch (err) {
                        reportError(err);
                    } finally {
                        busy = false;
                    }
                }
            }, 150);
        }
    });
    obs.observe(chatEl, { childList: true, subtree: true });
    if (settings().htmlBreaks) chatEl.querySelectorAll('.mes .mes_text').forEach(fixHtmlBreaks);
}

async function toggleMessage(id) {
    if (busy) return;
    busy = true;
    try {
        const undo = canUndo(id);
        const msg = ctx().chat[id];
        if (settings().viewOnly && msg && !canRestore(id)) {
            msg.extra = msg.extra || {};
            msg.extra[VIEW] = !undo;
            await paintView([id], true);
            const p = painted.get(document.querySelector(`#chat .mes[mesid="${id}"] .mes_text`));
            if (!undo && p?.src === p?.out) toastr.info(explainUnchanged(sourceOf(msg)), '문단 정리');
            if (saveLater) saveLater();
            else await (ctx().saveChat ?? ctx().saveChatConditional)?.();
            return;
        }
        const changed = undo ? restore(id) : applyTo(id);
        if (changed) {
            await refresh([id]);
        } else {
            // Text is already fine: the problem may be how it shows inside raw HTML.
            const c = ctx();
            rerender(id, c.chat[id]);
            const el = document.querySelector(`#chat .mes[mesid="${id}"] .mes_text`);
            const shown = fixHtmlBreaks(el);
            if (shown) toastr.success('글은 이미 정리돼 있어서, 화면 줄바꿈만 맞췄어요.', '문단 정리');
            else toastr.info(explainUnchanged(c.chat[id]?.extra?.display_text ?? c.chat[id]?.mes), '문단 정리');
        }
    } catch (err) {
        reportError(err);
    } finally {
        busy = false;
    }
}

const RANGE_LABEL = { 20: '최근 20개', 50: '최근 50개', 100: '최근 100개', screen: '화면에 불러온 메시지', all: '이 채팅 전체' };

function rangeIds(range) {
    const { chat } = ctx();
    const all = chat.map((_, i) => i);
    if (range === 'all') return all;
    if (range === 'screen') {
        return [...document.querySelectorAll('#chat .mes[mesid]')].map((el) => Number(el.getAttribute('mesid'))).filter((i) => chat[i]);
    }
    return all.slice(-Number(range || 50));
}

async function applyAll(undo = false, range = settings().bulkRange) {
    const { chat, Popup, POPUP_RESULT } = ctx();
    if (!chat?.length || busy) return 0;
    const ids = rangeIds(range);
    if (range === 'all' && ids.length > 100) {
        const ok = await Popup.show.confirm(
            undo ? `메시지 ${ids.length}개를 모두 되돌릴까요?` : `메시지 ${ids.length}개를 모두 정리할까요?`,
            '긴 채팅은 몇 초 걸릴 수 있어요. 되돌리기 기록은 메시지마다 아주 작게만 남아요.',
        );
        if (ok !== POPUP_RESULT.AFFIRMATIVE) return 0;
    }

    busy = true;
    const changed = [];
    const progress = ids.length > 300 ? toastr.info('정리하는 중…', '문단 정리', { timeOut: 0, extendedTimeOut: 0 }) : null;
    try {
        for (let k = 0; k < ids.length; k++) {
            const id = ids[k];
            const msg = chat[id];
            if (settings().viewOnly && msg && !(undo && canRestore(id, chat))) {
                if (!eligibleBase(msg) || wantsView(msg) === !undo) continue;
                msg.extra = msg.extra || {};
                msg.extra[VIEW] = !undo;
                changed.push(id);
            } else if (undo ? restore(id) : eligibleBase(msg) && applyTo(id)) changed.push(id);
            if (k % 150 === 149) await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
        }
        await refresh(changed);
        if (settings().viewOnly) await paintView(onScreen(), true);
    } catch (err) {
        reportError(err);
    } finally {
        busy = false;
        if (progress) toastr.clear(progress);
    }
    const where = RANGE_LABEL[range] ?? '';
    toastr.success(changed.length ? `${where}에서 ${changed.length}개를 ${undo ? '되돌렸어요' : '정리했어요'}.` : `${where}에 ${undo ? '되돌릴' : '정리할'} 메시지가 없어요.`, '문단 정리');
    return changed.length;
}

// ---------- only on screen ----------
// The chat file and what the AI reads stay as they were; just the picture on screen is formatted.

const VIEW = `${MODULE}_view`; // the user's own choice for one message in this mode: true / false
const painted = new WeakMap(); // .mes_text → { src, out, first, tries }

const wantsView = (msg) => eligibleBase(msg) && (msg.extra?.[VIEW] ?? (active().auto && !msg.extra?.[OFF]));
const sourceOf = (msg) => String(msg.extra?.display_text ?? msg.mes);

function isPainted(mes, id) {
    const el = mes.querySelector('.mes_text');
    const p = painted.get(el);
    const msg = ctx().chat[id];
    return !!p && !!msg && p.src === sourceOf(msg) && p.first === el.firstChild;
}

/** Someone else draws in this message (cards, frames) or it is being edited: hands off. */
function isBusyElement(el, src) {
    return !!el.querySelector('iframe, textarea') || /```[^\n]*\n\s*<|<body[\s>]|<script/i.test(src);
}

function isStreaming(id) {
    const c = ctx();
    return id === c.chat.length - 1 && !!c.streamingProcessor && !c.streamingProcessor.isFinished && !c.streamingProcessor.isStopped;
}

async function paintView(ids, force = false) {
    const c = ctx();
    const chat = c.chat;
    let last = performance.now();
    for (const id of ids) {
        const msg = chat[id];
        const mes = document.querySelector(`#chat .mes[mesid="${id}"]`);
        const el = mes?.querySelector('.mes_text');
        if (!el || !msg || typeof msg.mes !== 'string' || isStreaming(id)) continue;
        if (!force && isPainted(mes, id)) continue;
        const src = sourceOf(msg);
        const before = painted.get(el);
        const out = settings().viewOnly && wantsView(msg) ? formatText(src, formatOptions()) : src;
        // Never painted and nothing to change: leave SillyTavern's own drawing.
        if (out === src && (!before || before.out === before.src)) {
            painted.set(el, { src, out, first: el.firstChild, tries: 0 });
            continue;
        }
        if (isBusyElement(el, src)) continue;
        // Another extension may keep redrawing the same text. Give in after a few rounds instead of fighting.
        const tries = !force && before?.src === src ? before.tries + 1 : 0;
        if (tries > 3) continue;
        rerender(id, out === src ? msg : { ...msg, mes: out, extra: { ...msg.extra, display_text: out } });
        if (settings().htmlBreaks) fixHtmlBreaks(el);
        painted.set(el, { src, out, first: el.firstChild, tries });
        if (performance.now() - last > 12) { // long chats: let the page breathe
            await new Promise((r) => setTimeout(r, 0));
            if (ctx().chat !== chat) return;
            last = performance.now();
        }
    }
    syncButtons(ids);
}

const onScreen = () => rangeIds('screen').reverse(); // newest first: that is what the user is looking at

/** Settings changed: redraw what this mode has drawn. */
let repaintTimer = null;
function repaintSoon() {
    clearTimeout(repaintTimer);
    repaintTimer = setTimeout(() => paintView(onScreen(), true).catch(reportError), 200);
}

// ---------- message button ----------

/** All messages on screen, or only the given ones. */
function syncButtons(ids = null) {
    const { chat } = ctx();
    const rows = ids?.length < 20 ? ids.map((id) => document.querySelector(`#chat .mes[mesid="${id}"]`)).filter(Boolean) : document.querySelectorAll('#chat .mes');
    rows.forEach((el) => {
        let btn = el.querySelector('.parabreak_mes_btn');
        if (!btn) {
            const box = el.querySelector('.extraMesButtons');
            if (!box) return;
            btn = makeButton();
            box.prepend(btn);
        }
        const id = Number(el.getAttribute('mesid'));
        const undo = canUndo(id, chat);
        btn.classList.toggle('fa-paragraph', !undo);
        btn.classList.toggle('fa-rotate-left', undo);
        const title = undo ? '문단 정리 되돌리기' : '문단 정리';
        if (btn.title !== title) btn.title = title;
    });
}

function makeButton() {
    const btn = document.createElement('div');
    btn.className = 'mes_button parabreak_mes_btn fa-solid fa-paragraph interactable';
    btn.title = '문단 정리';
    btn.tabIndex = 0;
    return btn;
}

function installMessageButton() {
    const tpl = document.querySelector('#message_template .extraMesButtons');
    if (tpl && !tpl.querySelector('.parabreak_mes_btn')) tpl.prepend(makeButton());
    $(document).on('click', '.parabreak_mes_btn', function () {
        const id = Number($(this).closest('.mes').attr('mesid'));
        if (!Number.isNaN(id)) toggleMessage(id);
    });
}

// ---------- settings panel ----------

const PANEL = `
<div id="parabreak_settings" class="extension_settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b><i class="fa-solid fa-paragraph"></i> 문단 정리 <small class="pb-ver">v${VERSION}</small></b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
     <div class="pb-body">

      <label class="pb-switch-row">
        <span class="pb-row-text"><b>자동 정리</b><small>새 답변이 오면 바로 정리해요</small></span>
        <input type="checkbox" data-key="auto">
      </label>
      <div class="pb-styles" role="radiogroup" aria-label="정리 스타일">
        ${Object.entries(STYLES).map(([k, v]) => `<button type="button" class="pb-style" role="radio" data-style="${k}">
          <span class="pb-art pb-art-${k}" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
          <b>${v.name}</b><small>${v.desc}</small>
        </button>`).join('')}
      </div>
      <small class="pb-custom">직접 맞춘 설정을 쓰는 중이에요. 위에서 고르면 바뀌어요.</small>

      <label class="pb-char">
        <i class="fa-solid fa-user-pen"></i>
        <span class="pb-row-text"><b></b><small></small></span>
        <input type="checkbox" id="parabreak_own">
      </label>

      <div class="pb-section">
        <div class="pb-title pb-title-row">미리보기 <button type="button" id="parabreak_edit" aria-expanded="false"><i class="fa-solid fa-pen"></i> 예문 바꾸기</button></div>
        <textarea id="parabreak_sample" class="text_pole pb-sample" rows="4" hidden></textarea>
        <div id="parabreak_preview" class="pb-preview mes_text"></div>
      </div>

      <details class="pb-more">
        <summary><i class="fa-solid fa-sliders"></i> 자세히 <i class="fa-solid fa-chevron-down pb-arrow"></i></summary>
        <div class="pb-more-body">
          <div class="pb-group">
            <div class="pb-title">대사</div>
            <label class="checkbox_label"><input type="checkbox" data-key="dialogue"><span>대사를 따로 줄에 두기</span></label>
            <div class="pb-indent" data-needs="dialogue">
              <div class="pb-seg" data-key="dialogueGap">
                <button type="button" data-val="para">빈 줄 띄우기</button>
                <button type="button" data-val="line">줄만 바꾸기</button>
              </div>
              <div class="pb-chips">
                <span class="pb-chip-label">대사로 볼 따옴표</span>
                <label class="pb-chip"><input type="checkbox" data-key="quoteDouble"><span>"…" “…”</span></label>
                <label class="pb-chip"><input type="checkbox" data-key="quoteCorner"><span>「…」『…』</span></label>
                <label class="pb-chip"><input type="checkbox" data-key="quoteSingle"><span>'…' ‘…’</span></label>
              </div>
            </div>
          </div>
          <div class="pb-group">
            <div class="pb-title">서술</div>
            <label class="checkbox_label" data-blocked="sentencePerLine"><input type="checkbox" data-key="join"><span>뚝뚝 끊긴 짧은 문단 잇기</span></label>
            <label class="checkbox_label"><input type="checkbox" data-key="sentencePerLine"><span>문장마다 줄바꿈</span></label>
            <div class="pb-slider-row">
              <span>긴 문단 나누기</span>
              <input type="range" min="0" max="4" step="1" data-key="paraLength" aria-label="긴 문단 나누기">
              <span class="pb-badge" id="parabreak_max_val"></span>
            </div>
            <small class="pb-note" id="parabreak_max_note"></small>
          </div>
          <div class="pb-group">
            <div class="pb-title">그 밖에</div>
            <label class="checkbox_label pb-opt"><input type="checkbox" data-key="tidy"><span>기호 다듬기<small>짝 없는 *, 겹친 ……·!!!!, 띄어쓰기를 고쳐요</small></span></label>
            <label class="checkbox_label pb-opt"><input type="checkbox" data-key="viewOnly"><span>화면에서만 정리<small>저장된 채팅과 AI가 읽는 글은 원문 그대로예요</small></span></label>
            <label class="checkbox_label"><input type="checkbox" data-key="applyUser"><span>내 메시지도 정리</span></label>
            <label class="checkbox_label"><input type="checkbox" data-key="htmlBreaks"><span>HTML 안 글도 줄바꿈 보이기</span></label>
          </div>
        </div>
      </details>

      <div class="pb-section">
        <div class="pb-title">지난 메시지</div>
        <div class="pb-bulk">
          <select id="parabreak_range" class="text_pole">
            <option value="20">최근 20개</option>
            <option value="50">최근 50개</option>
            <option value="100">최근 100개</option>
            <option value="screen">화면에 불러온 메시지</option>
            <option value="all">이 채팅 전체</option>
          </select>
          <div class="pb-actions">
            <div id="parabreak_all" class="menu_button" title="고른 범위를 정리해요"><i class="fa-solid fa-wand-magic-sparkles"></i> 정리</div>
            <div id="parabreak_undo_all" class="menu_button" title="고른 범위에서 정리한 걸 원래대로 돌려요"><i class="fa-solid fa-rotate-left"></i> 되돌리기</div>
          </div>
        </div>
      </div>
      <small class="pb-hint">메시지 메뉴(⋯)의 <i class="fa-solid fa-paragraph"></i> 버튼으로 한 개씩 정리하거나 되돌릴 수 있어요. 코드 블록·HTML·목록·제목 줄은 건드리지 않아요.</small>
     </div>
    </div>
  </div>
</div>`;

function renderPreview() {
    const sample = $('#parabreak_sample').val();
    const out = formatText(String(sample ?? ''), formatOptions());
    const { messageFormatting } = ctx();
    let html;
    try {
        html = messageFormatting(out, '', false, false, -1);
    } catch {
        html = $('<div>').text(out).html().replace(/\n/g, '<br>');
    }
    $('#parabreak_preview').html(html);
    if (settings().htmlBreaks) fixHtmlBreaks(document.getElementById('parabreak_preview'));
}

function syncPanel() {
    const s = active();
    const $p = $('#parabreak_settings');
    $p.find('input[type=checkbox][data-key]').each(function () {
        this.checked = !!s[this.dataset.key];
    });
    $p.find('input[type=range][data-key]').each(function () {
        this.value = s[this.dataset.key];
    });
    $p.find('.pb-seg').each(function () {
        const v = s[this.dataset.key];
        $(this).find('button').each(function () {
            $(this).toggleClass('active', this.dataset.val === v);
        });
    });
    const lv = PARA_LEVELS[Number(s.paraLength)] ?? PARA_LEVELS[3];
    $('#parabreak_max_val').text(lv.label);
    $('#parabreak_max_note').text(lv.chars ? `${lv.chars}자 넘는 문단만 나눠요` : '문단은 그대로 두고 대사만 떼어요');
    $p.find('[data-needs]').toggleClass('pb-disabled', !s.dialogue);
    $p.find('[data-blocked]').toggleClass('pb-disabled', !!s.sentencePerLine);
    const style = styleOf(s);
    $p.find('.pb-style').each(function () {
        $(this).toggleClass('active', this.dataset.style === style).attr('aria-checked', String(this.dataset.style === style));
    });
    $p.find('.pb-custom').toggle(!style);
    const now = who();
    const own = !!now && !!settings().perChar[now.key];
    $p.find('.pb-char').toggle(!!now).toggleClass('on', own);
    $p.find('.pb-char b').text(now ? `${now.name}만 따로` : '');
    $p.find('.pb-char small').text(own ? '여기서 바꾸는 건 이 봇에만 적용돼요' : '켜면 이 봇의 설정을 따로 기억해요');
    $('#parabreak_own').prop('checked', own);
    $p.toggleClass('pb-off', !s.auto);
    renderPreview();
}

function bindPanel() {
    const s = settings();
    const save = () => {
        ctx().saveSettingsDebounced();
        syncPanel();
        if (s.viewOnly) repaintSoon();
    };
    const $p = $('#parabreak_settings');
    $p.on('change', 'input[type=checkbox][data-key]', function () {
        setOption(this.dataset.key, this.checked);
        save();
        if (this.dataset.key === 'viewOnly' && !this.checked) repaintSoon(); // back to the original drawing
        if (this.dataset.key === 'htmlBreaks') {
            const c = ctx();
            document.querySelectorAll('#chat .mes[mesid]').forEach((el) => {
                const id = Number(el.getAttribute('mesid'));
                if (c.chat[id]) rerender(id, c.chat[id]);
                if (s.htmlBreaks) fixHtmlBreaks(el.querySelector('.mes_text'));
            });
            if (s.viewOnly) repaintSoon();
        }
    });
    $p.on('input', 'input[type=range][data-key]', function () {
        setOption(this.dataset.key, Number(this.value));
        save();
    });
    $p.on('click', '.pb-seg button', function () {
        setOption($(this).closest('.pb-seg').data('key'), this.dataset.val);
        save();
    });
    $p.on('click', '.pb-style', function () {
        for (const [k, v] of Object.entries(STYLES[this.dataset.style].set)) setOption(k, v);
        save();
    });
    $('#parabreak_own').on('change', function () {
        const key = who()?.key;
        if (!key) return;
        if (this.checked) s.perChar[key] = Object.fromEntries(PER_CHAR.map((k) => [k, s[k]]));
        else delete s.perChar[key];
        save();
    });
    $('#parabreak_edit').on('click', function () {
        const box = document.getElementById('parabreak_sample');
        box.hidden = !box.hidden;
        this.setAttribute('aria-expanded', String(!box.hidden));
        if (!box.hidden) box.focus();
    });
    $('#parabreak_sample').val(SAMPLE).on('input', renderPreview);
    $('#parabreak_range').val(String(s.bulkRange)).on('change', function () {
        s.bulkRange = this.value;
        ctx().saveSettingsDebounced();
    });
    $('#parabreak_all').on('click', () => applyAll(false));
    $('#parabreak_undo_all').on('click', () => applyAll(true));
}

// ---------- slash command ----------

function registerCommand() {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = ctx();
    if (!SlashCommandParser?.addCommandObject) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'parabreak',
        returns: 'number of changed messages',
        callback: async (_named, unnamed) => {
            const arg = String(unnamed ?? '').trim();
            const { chat } = ctx();
            if (arg === 'all') return String(await applyAll(false, 'all'));
            if (arg === 'undo') return String(await applyAll(true, 'all'));
            const recent = arg.match(/^recent\s+(\d+)$/);
            if (recent) return String(await applyAll(false, recent[1]));
            const id = arg === '' ? chat.length - 1 : Number(arg);
            if (Number.isNaN(id) || !chat[id]) return '0';
            busy = true;
            try {
                const changed = applyTo(id);
                if (changed) await refresh([id]);
                if (changed && settings().viewOnly) await paintView([id], true);
                return changed ? '1' : '0';
            } finally {
                busy = false;
            }
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'message id, "all", or "undo" (default: last message)',
                typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.NUMBER],
                isRequired: false,
            }),
        ],
        helpString: '<div>문단 정리. <code>/parabreak</code> 마지막 메시지, <code>/parabreak 12</code> 12번, <code>/parabreak recent 30</code> 최근 30개, <code>/parabreak all</code> 채팅 전체, <code>/parabreak undo</code> 전체 되돌리기.</div>',
    }));
}

// ---------- init ----------

let started = false;
function init() {
    if (started || !document.getElementById('extensions_settings2')) return;
    started = true;
    settings();
    document.getElementById('extensions_settings2')?.insertAdjacentHTML('beforeend', PANEL);
    bindPanel();
    syncPanel();
    installMessageButton();
    registerCommand();
    syncButtons();
    watchChat();

    const { eventSource } = ctx();
    const eventTypes = ctx().eventTypes ?? ctx().event_types;
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        syncPanel(); // the settings on show may belong to another character now
        if (settings().viewOnly) paintView(onScreen()).catch(reportError);
    });
    eventSource.on(eventTypes.MESSAGE_RECEIVED, onReceived);
    eventSource.on(eventTypes.MESSAGE_SENT, onReceived);
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, onRendered);
    eventSource.on(eventTypes.USER_MESSAGE_RENDERED, onRendered);
    eventSource.on(eventTypes.MESSAGE_UPDATED, onUpdated);
    for (const ev of [eventTypes.CHAT_CHANGED, eventTypes.MORE_MESSAGES_LOADED, eventTypes.MESSAGE_SWIPED, eventTypes.MESSAGE_UPDATED]) {
        if (ev) eventSource.on(ev, () => setTimeout(syncButtons, 0)); // no ids: the whole screen
    }
}

jQuery(() => {
    try {
        init();
    } catch (err) {
        console.error(LOG, 'init failed', err);
    }
    const { eventSource } = ctx();
    const eventTypes = ctx().eventTypes ?? ctx().event_types;
    eventSource.on(eventTypes.APP_READY, init);
});
