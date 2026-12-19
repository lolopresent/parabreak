// Compact undo records. Formatting only changes whitespace and emphasis markers,
// so instead of keeping a full copy of the original we keep a small patch.

export function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return h;
}

const SOFT = /[\s*]/;

/** Ops that turn `out` back into `orig`: [outPos, deleteCount, insertText]. null if not representable. */
function makePatch(orig, out) {
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < orig.length || j < out.length) {
        if (i < orig.length && j < out.length && orig[i] === out[j]) {
            i++;
            j++;
            continue;
        }
        const start = j;
        let ins = '';
        let moved = false;
        while (j < out.length && SOFT.test(out[j]) && out[j] !== orig[i]) {
            j++;
            moved = true;
        }
        while (i < orig.length && SOFT.test(orig[i]) && orig[i] !== out[j]) {
            ins += orig[i++];
            moved = true;
        }
        if (!moved) return null;
        ops.push([start, j - start, ins]);
        if (ops.length > 400) return null;
    }
    return ops;
}

function applyPatch(out, ops) {
    let res = '';
    let pos = 0;
    for (const [at, del, ins] of ops) {
        res += out.slice(pos, at) + ins;
        pos = at + del;
    }
    return res + out.slice(pos);
}

/** Record for `orig` → `out`. Falls back to a full copy if a patch can't express it. */
export function makeRecord(orig, out) {
    const ops = makePatch(orig, out);
    const base = { n: out.length, h: hash(out) };
    if (ops && applyPatch(out, ops) === orig) return { ...base, p: ops };
    return { ...base, orig };
}

/** Does `text` still start with the formatted output this record describes? */
export function recordMatches(rec, text, { prefix = false } = {}) {
    if (!rec || typeof text !== 'string') return false;
    if (typeof rec.out === 'string') return prefix ? text.startsWith(rec.out) : text === rec.out; // v1.0.x records
    if (!prefix && text.length !== rec.n) return false;
    return text.length >= rec.n && hash(text.slice(0, rec.n)) === rec.h;
}

/** Original text for the formatted part of `text` (plus any tail added later). */
export function recordOriginal(rec, text) {
    if (typeof rec.out === 'string') return rec.orig + text.slice(rec.out.length);
    const head = text.slice(0, rec.n);
    const tail = text.slice(rec.n);
    return (rec.p ? applyPatch(head, rec.p) : rec.orig) + tail;
}
