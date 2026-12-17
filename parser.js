/* OVO Parser: browser-only extraction from OVO Cache Companion 1.0.20. No network, storage, interception, or replay. */
(function(root) {
"use strict";
    function extractCachedTextBase(raw) {
        const original = String(raw || "");
        const source = original.trim().replace(/^\)\]\}'\s*/, "");
        const roots = [];

        try {
            roots.push(JSON.parse(source));
        } catch (_) {
            // 兼容按行分隔的 JSON 响应
            for (const line of source.split(/\r?\n/)) {
                const part = line.trim().replace(/^\)\]\}'\s*/, "");
                if (!part) continue;
                try { roots.push(JSON.parse(part)); } catch (_) {}
            }
        }

        // 先兼容标准 Gemini candidates 响应
        const standardTexts = [];
        function walkStandard(value, depth = 0) {
            if (depth > 24 || value == null || typeof value !== "object") return;
            if (Array.isArray(value)) {
                for (const item of value) walkStandard(item, depth + 1);
                return;
            }
            if (Array.isArray(value.candidates)) {
                for (const candidate of value.candidates) {
                    for (const part of candidate?.content?.parts || []) {
                        if (typeof part?.text === "string" && part.text) standardTexts.push(part.text);
                    }
                }
            }
            for (const [key, child] of Object.entries(value)) {
                if (key !== "candidates") walkStandard(child, depth + 1);
            }
        }
        for (const root of roots) walkStandard(root);
        if (standardTexts.length) {
            return { text: standardTexts.join(""), parsed: true, format: "gemini" };
        }

        // AI Studio GenerateContent 使用嵌套数组；文本块通常表现为 [null, "文本"]。
        // 按原数组遍历顺序收集，不去重，避免误删模型连续输出的重复片段。
        const wireTexts = [];
        const fnTexts = []; // 函数调用参数里的正文：["response",[null,null,"正文"]]
        function walkWire(value, depth = 0) {
            if (depth > 32 || value == null || typeof value !== "object") return;
            if (!Array.isArray(value)) {
                for (const child of Object.values(value)) walkWire(child, depth + 1);
                return;
            }
            if (value.length === 3 && value[0] === null && value[1] === null && typeof value[2] === "string") {
                if (value[2]) fnTexts.push(value[2]);
                return;
            }
            if (value.length === 2 && value[0] === null && typeof value[1] === "string") {
                const text = value[1];
                if (text && !/^(?:model|user|assistant|system)$/i.test(text.trim())) {
                    wireTexts.push(text);
                }
                return;
            }
            for (const child of value) walkWire(child, depth + 1);
        }
        for (const root of roots) walkWire(root);
        if (fnTexts.length) {
            return { text: fnTexts.join(""), parsed: true, format: "aistudio-wire-fncall" };
        }
        if (wireTexts.length) {
            return { text: wireTexts.join(""), parsed: true, format: "aistudio-wire" };
        }

        // 断线时 JSON 可能只写入了一部分，整段 JSON.parse 会失败。
        // 仍尝试从已收到的原始字节中恢复完整的 [null, "文本片段"]。
        const recovered = [];
        const pairPattern = /\[\s*null\s*,\s*(?:null\s*,\s*)?"/g;
        let match;
        while ((match = pairPattern.exec(source))) {
            const quoteStart = pairPattern.lastIndex - 1;
            let escaped = false;
            let quoteEnd = -1;
            for (let i = quoteStart + 1; i < source.length; i++) {
                const ch = source[i];
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (ch === "\\") {
                    escaped = true;
                    continue;
                }
                if (ch === '"') {
                    quoteEnd = i;
                    break;
                }
            }
            if (quoteEnd < 0) break;
            try {
                const value = JSON.parse(source.slice(quoteStart, quoteEnd + 1));
                if (typeof value === "string" && value && !/^(?:model|user|assistant|system)$/i.test(value.trim())) {
                    recovered.push(value);
                }
            } catch (_) {}
            pairPattern.lastIndex = quoteEnd + 1;
        }
        if (recovered.length) {
            return { text: recovered.join(""), parsed: true, format: "aistudio-wire-partial" };
        }

        // OVO / SillyTavern 有时交付的已经是解包后的纯文本，而非 Gemini JSON。
        // 识别外层 act_curtain 及其内部结构标签，直接将整段文本交给后续过滤器。
        if (/<(?:act_curtain|story-record|content|ActionChoices|xjw_status|xxs_postscript|imgthink)\b/i.test(source)) {
            return { text: original, parsed: true, format: "ovo-plain-text" };
        }

        return { text: original, parsed: false, format: "raw" };
    }

    // 正文被模型包成分段 JSON：{"seg_1":{"beat":"..","text":".."}, ..., "tw_postscript":".."}
    // 只取各段 text，按段号拼接；beat 和 tw_postscript 丢弃。
    function unwrapSegmentJson(text) {
        let s = String(text || "").trim();
        if (!s) return null;
        s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
        if (s[0] !== "{" || !/"seg_?\d+"\s*:/i.test(s)) return null;
        const num = k => parseInt(String(k).replace(/\D/g, ""), 10) || 0;
        const parts = [];
        let obj = null;
        try { obj = JSON.parse(s); } catch (_) {}
        if (obj && typeof obj === "object") {
            const keys = Object.keys(obj).filter(k => /^seg_?\d+$/i.test(k)).sort((a, b) => num(a) - num(b));
            for (const k of keys) {
                const v = obj[k];
                const t = typeof v === "string" ? v : (v && typeof v.text === "string" ? v.text : "");
                if (t) parts.push(t);
            }
        } else {
            // 残缺 JSON：逐段抠 "text":"..."，最后一段没收尾引号也尽量救回来
            const decode = raw => {
                try { return JSON.parse('"' + raw + '"'); } catch (_) {}
                try { return JSON.parse('"' + raw.replace(/\\(?!["\\\/bfnrtu])/g, "\\\\") + '"'); } catch (_) {}
                return raw.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
            };
            const re = /"seg_?(\d+)"\s*:\s*\{[\s\S]*?"text"\s*:\s*"((?:[^"\\]|\\.)*)("?)/gi;
            const found = [];
            let m;
            while ((m = re.exec(s))) {
                found.push({ n: parseInt(m[1], 10), t: decode(m[2]) });
                if (!m[3]) break; // 没有收尾引号 = 被截断的最后一段
            }
            found.sort((a, b) => a.n - b.n);
            for (const f of found) if (f.t) parts.push(f.t);
        }
        return parts.length ? parts.join("") : null;
    }

    // 仅恢复 <content> 前的前置思维链结构，不触碰正文或后续生图思维链。
    function formatPreludeSegments(text) {
        let p = String(text || "");
        if (!p) return p;

        // Phase 标题独立成行；标题正文另起一行，兼容带【】和普通标题。
        p = p.replace(/[ \t]*(?=## Phase(?:【|\s))/g, "\n");
        p = p.replace(/(## Phase【[^】]+】)[ \t]+/g, "$1\n");
        p = p.replace(/(## Phase )([^\s]+)[ \t]+/g, "$1$2\n");

        // Step 标题独立成行，标题名后立即换行，不依赖固定标题词表。
        p = p.replace(/[ \t]*(?=### Step \d+\.)/g, "\n");
        p = p.replace(/(### Step \d+\.\s*[^\s]+)[ \t]+/g, "$1\n");

        // 快照、行为推断、确定等小标题独立成行。
        p = p.replace(/[ \t]*(?=\[(?:情绪快照|行为推断)\]|【确定】)/g, "\n");
        p = p.replace(/(\[(?:情绪快照|行为推断)\]|【确定】)[ \t]+/g, "$1\n");

        // 编号条目在中文句末标点后换行；只识别编号后紧跟中文的条目，避免拆小数。
        p = p.replace(/(?<=[。；：])[ \t]*(?=\d{1,2}\.(?=[\u4e00-\u9fff【]))/g, "\n");
        p = p.replace(/([：])[ \t]*(?=\d{1,2}\.(?=[\u4e00-\u9fff【]))/g, "$1\n");

        // 统一连续空行，不改动英文单词之间的普通空格。
        return p.replace(/\n{3,}/g, "\n\n").trim();
    }

    // 模型常把换行压成空格：正文段落只剩全角缩进，标签全挤在一行。
    // 这里按"正则可渲染"的结构还原；已经有换行的地方不会重复加（可重复执行）。
    function restoreBreaks(text) {
        let t = String(text || "");
        // <story-record> 是酒馆原生可折叠思维链标签：只整理标签内部，保留完整开闭标签。
        t = t.replace(/(<story-record(?:\s[^>]*)?>)([\s\S]*?)(<\/story-record\s*>)/gi,
            (m, open, inner, close) => open + formatPreludeSegments(inner) + close);

        if (!/<content>/.test(t)) return t;

        // 仅格式化 <content> 前的前置思维链；后续内容原样交给既有规则。
        const preludeContentIndex = t.indexOf("<content>");
        const preludeHead = t.slice(0, preludeContentIndex);
        const preludeRest = t.slice(preludeContentIndex);
        t = formatPreludeSegments(preludeHead) + preludeRest;

        // 1. <content> 内：段首缩进（全角双空格）换成空行分段
        t = t.replace(/<content>[\s\u3000]*/, "<content>\n");
        const ci = t.indexOf("<content>");
        const ce = t.indexOf("</content>", ci);
        const head = t.slice(0, ci + 9);
        const body = ce >= 0 ? t.slice(ci + 9, ce) : t.slice(ci + 9);
        const tail = ce >= 0 ? t.slice(ce) : "";
        t = head + body.replace(/\s*\u3000{2}(?=\S)/g, "\n\n") + tail;

        // 2. 标签独占一行
        t = t.replace(/(\S)([ \t]*)\n?[ \t]*<content>[ \t]*\n?/, "$1$2\n<content>\n");
        t = t.replace(/[ \t\r\n]*<\/content>[ \t]*\n?/, "\n</content>\n");
        t = t.replace(/([^\n])[ \t]*(:::newspaper)/, "$1\n$2");   // 报纸块本身保持单行

        // 3. 选项：<ActionChoices> 后换行，一项一行，闭合标签跟在末项后面
        t = t.replace(/<ActionChoices>([\s\S]*?)<\/ActionChoices>[ \t]*\n?/g, (m, inner) => {
            const raw = inner.trim();
            const items = (/\n/.test(raw) ? raw.split(/\n+/)
                : raw.split(/(?<=。”|！”|？”|。|！|？)[ \t]+(?=\S)/))
                .map(x => x.trim()).filter(Boolean);
            return "<ActionChoices> \n" + items.join(" \n") + " </ActionChoices> \n";
        });

        // 4. 图片思考块：<imgthink> / </imgthink> 各占一行，标题和 image### 各占一行
        t = t.replace(/([^\n])[ \t]*<imgthink>/g, "$1\n<imgthink>");
        t = t.replace(/<imgthink>[ \t]*\n?[ \t]*/g, "<imgthink> \n");
        t = t.replace(/[ \t]*\n?[ \t]*<\/imgthink>[ \t]*\n?[ \t]*/g, "\n</imgthink>\n");
        t = t.replace(/(title###[^#]*###)[ \t]*\n?[ \t]*(?=image###)/g, "$1\n");

        // 5. 彩蛋：eggroom / eggmsg / eggend 各占一行，不留空行
        t = t.replace(/\s*(egg(?:room|msg|end)###)/g, " \n$1");
        t = t.replace(/(eggend###)\s*(?=<UpdateVariable>)/, "$1 \n");

        // 6. 变量块：只拆 <UpdateVariable> 和 <Analysis> 的头尾，其余保持原样
        t = t.replace(/([^\n])[ \t]*(<UpdateVariable>)/, "$1 \n$2");
        t = t.replace(/<UpdateVariable>\s*/, "<UpdateVariable> \n");
        t = t.replace(/<\/Analysis>\s*(?=<LitMap>)/, "</Analysis> \n");

        return t.replace(/^\s+/, "");
    }

    // 去掉 OVO 分幕外壳。每幕内部的首尾空白属于标签排版，不应残留在幕间；
    // 将连续分幕先分别取出并清理边缘空白，再用一个普通段落间距连接。
    // 幕内正文的自然段落换行保持不变。
    // 分幕标签自身上下各带一处分段；移除标签及其边缘空白，不额外制造段落间距。
    // 段与段之间的换行由正文原有分段逻辑负责，因此这里直接拼接清理后的幕内容。
    function stripActCurtainTags(text) {
        const source = String(text || "");
        const curtainRe = /<act_curtain\b[^>]*>([\s\S]*?)<\/act_curtain\s*>/gi;
        let output = "";
        let lastIndex = 0;
        let hasPreviousCurtain = false;
        let match;
        while ((match = curtainRe.exec(source))) {
            const gap = source.slice(lastIndex, match.index);
            // 两个分幕块之间如果只有空白，说明这是幕标签自身留下的分段；
            // 直接丢弃，不把原幕位置的换行带进最终正文。
            if (!hasPreviousCurtain || gap.trim()) output += gap;
            const body = match[1].replace(/^[ \t\r\n\u3000]+|[ \t\r\n\u3000]+$/g, "");
            output += body;
            lastIndex = curtainRe.lastIndex;
            hasPreviousCurtain = true;
        }
        output += source.slice(lastIndex);
        // 去掉残留的孤立幕标签，不压缩幕内正文的自然段落。
        return output.replace(/<\/?act_curtain\b[^>]*>/gi, "");
    }
    // 只规范 <content> 正文内部的空行：段落之间最多保留一个空行。
    // 兼容空白行中的全角空格，正文外的思维链/状态栏/生图模块保持原样。
    function normalizeContentParagraphSpacing(text) {
        const source = String(text || "");
        const openRe = /<content\b[^>]*>/i;
        const open = openRe.exec(source);
        if (!open) return source;
        const bodyStart = open.index + open[0].length;
        const closeIndex = source.indexOf("</content>", bodyStart);
        if (closeIndex < 0) return source;

        const body = source.slice(bodyStart, closeIndex)
            .replace(/\r\n?/g, "\n")
            // 删除只含空格的行，再把任意数量的连续空行压成恰好一个空行。
            .replace(/^[ \t\u3000]+$/gm, "")
            .trim()
            .replace(/\n{3,}/g, "\n\n")
            // 只在真正的段落边界补统一缩进，不改动段内单换行。
            .split("\n\n")
            .map(paragraph => paragraph.trim())
            .filter(Boolean)
            .map(paragraph => "　　" + paragraph.replace(/^[ \t\u3000]+/, ""))
            .join("\n\n");

        return source.slice(0, bodyStart) + "\n" + body + "\n" + source.slice(closeIndex);
    }

    function extractCachedText(raw) {
        let out = extractCachedTextBase(raw);
        try {
            const joined = unwrapSegmentJson(out.text);
            if (joined) out = { text: joined, parsed: true, format: String(out.format || "raw") + "+seg" };
        } catch (_) {}
        return out;
    }

    // 在 Markdown 行内代码/围栏代码之外查找真正的 HTML 标签。
    // 反引号数量必须与开符完全一致，避免把说明文字中的伪标签当成结构边界。
    function findOpeningTagOutsideCode(text, tagName, fromIndex = 0) {
        const source = String(text);
        const tagRe = new RegExp(`^<${tagName}(?:\\s[^>]*)?>`, "i");
        let i = Math.max(0, fromIndex);
        while (i < source.length) {
            if (source[i] === "`") {
                let runEnd = i + 1;
                while (source[runEnd] === "`") runEnd++;
                const delimiter = source.slice(i, runEnd);
                let close = runEnd;
                let matched = -1;
                while (close < source.length) {
                    const tick = source.indexOf("`", close);
                    if (tick < 0) break;
                    let tickEnd = tick + 1;
                    while (source[tickEnd] === "`") tickEnd++;
                    if (tickEnd - tick === delimiter.length) {
                        matched = tickEnd;
                        break;
                    }
                    close = tickEnd;
                }
                if (matched >= 0) {
                    i = matched;
                    continue;
                }
                i = runEnd;
                continue;
            }
            if (source[i] === "<") {
                if (tagRe.test(source.slice(i))) return i;
            }
            i++;
        }
        return -1;
    }

    // 精简输出：按选项去掉思考块 / 草稿注释 / 绘图行，只保留正文。
    // 在代码片段之外定位闭合标签；反引号代码中的伪标签不参与判断。
    function findClosingTagOutsideCode(text, tagName, fromIndex = 0) {
        const source = String(text);
        const tagRe = new RegExp("^<\\/" + tagName + "\\s*>", "i");
        let i = Math.max(0, fromIndex);
        while (i < source.length) {
            if (source[i] === "\`") {
                let runEnd = i + 1;
                while (source[runEnd] === "\`") runEnd++;
                const delimiter = source.slice(i, runEnd);
                let close = runEnd, matched = -1;
                while (close < source.length) {
                    const tick = source.indexOf("\`", close);
                    if (tick < 0) break;
                    let tickEnd = tick + 1;
                    while (source[tickEnd] === "\`") tickEnd++;
                    if (tickEnd - tick === delimiter.length) { matched = tickEnd; break; }
                    close = tickEnd;
                }
                i = matched >= 0 ? matched : runEnd;
                continue;
            }
            if (source[i] === "<" && tagRe.test(source.slice(i))) return i;
            i++;
        }
        return -1;
    }

    // 修复 <prelude> 边界：真正 <content> 前没有闭合时补上闭合标签。
    function repairPreludeBoundary(text) {
        let t = String(text);
        const opener = t.match(/^\s*<prelude(?:\s[^>]*)?>/i);
        if (!opener) return t;
        const contentStart = findOpeningTagOutsideCode(t, "content", opener[0].length);
        if (contentStart < 0) return t;
        const closingStart = findClosingTagOutsideCode(t, "prelude", opener[0].length);
        if (closingStart < 0 || closingStart >= contentStart) {
            t = t.slice(0, contentStart) + "</prelude>\n" + t.slice(contentStart);
        }
        return t;
    }

    // 去掉成对标签块；遇到没闭合的开标签（断线或模型漏写）时做兜底：
    // 思维链一般在 <content> 之前，所以若后面还有真正的 <content>，只剪到 <content> 为止，保住正文；
    // 若后面没有 <content>，说明是断线残留，剪到末尾。
    function stripTagBlocks(text, tag) {
        const name = String(tag || "").trim();
        if (!name) return text;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const paired = new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}\\s*>`, "gi");
        const opener = new RegExp(`<${escaped}(?:\\s[^>]*)?>`, "i");
        const isContent = name.toLowerCase() === "content";
        let t = String(text).replace(paired, "");
        for (let guard = 0; guard < 20; guard++) {
            const m = opener.exec(t);
            if (!m) break;
            const afterOpener = m.index + m[0].length;
            const contentStart = isContent ? -1 : findOpeningTagOutsideCode(t, "content", afterOpener);
            if (contentStart >= 0) {
                t = t.slice(0, m.index) + t.slice(contentStart);
            } else {
                t = t.slice(0, m.index);
                break;
            }
        }
        return t;
    }

    function applyFilter(text, f) {
        let t = String(text);
        // 去掉思维链：<prelude>（以真实 <content> 为边界）和 <thinking>。受「去掉思考块」勾选控制。
        if (f.thinking) {
            t = repairPreludeBoundary(t);
            const preludePrefix = t.match(/^\s*<prelude(?:\s[^>]*)?>/i);
            if (preludePrefix) {
                const realContentStart = findOpeningTagOutsideCode(t, "content", preludePrefix[0].length);
                if (realContentStart >= 0) t = t.slice(realContentStart);
            }
            t = stripTagBlocks(t, "thinking");
            t = stripTagBlocks(t, "blend");
            t = stripTagBlocks(t, "electric");
            t = stripTagBlocks(t, "rainchain");
            // 酒馆原生可折叠的 story-record 思维链，纳入内置思维链识别。
            t = stripTagBlocks(t, "story-record");
            // 自定义思维链作为独立并列检测项，复用与 blend/electric 相同的标签块过滤及未闭合兜底。
            if (f.customThinkingTag) {
                const name = String(f.customThinkingTag).trim().replace(/^<\/?|\/?>(?:$)/g, "").trim();
                if (/^[\w:-]+$/.test(name)) t = stripTagBlocks(t, name);
            }
        }
        if (f.imgthink) t = stripTagBlocks(t, "imgthink");
        if (f.comments) {
            t = t.replace(/<!--[\s\S]*?-->/g, "");
            const open = t.indexOf("<!--"); // 断线时可能留下未闭合的半截草稿
            if (open >= 0) t = t.slice(0, open);
        }
        if (f.imgtags) t = t.replace(/^[ \t]*(?:title|image)###.*?###[ \t]*$/gm, "");
        if (f.custom && f.customTags) {
            const tags = f.customTags.split(/[\n,，;；]+/).map(x => x.trim())
                .filter(Boolean).map(x => x.replace(/^<\/?|\/?>(?:$)/g, "").trim()).filter(Boolean);
            for (const tag of tags) t = stripTagBlocks(t, tag);
        }
        t = t.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
        t = t.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
        return t;
    }

    const defaults = Object.freeze({ enabled: true, thinking: true, comments: true, imgthink: true, imgtags: false, custom: false, customTags: "", customThinkingTag: "" });
    function parse(raw, options = {}) {
        const filter = Object.assign({}, defaults, options.filter || {});
        let result = extractCachedText(raw);
        if (result.parsed) {
            const normalized = stripActCurtainTags(result.text);
            if (normalized !== result.text) {
                result = Object.assign({}, result, { text: normalized, format: result.format + "+curtain" });
            }
        }
        if (options.reflow && result.parsed) {
            try { const fixed = restoreBreaks(result.text); if (fixed !== result.text) result = Object.assign({}, result, { text: fixed, format: result.format + "+fmt", reflowed: true }); } catch (_) {}
        }
        if (result.parsed) {
            const normalized = normalizeContentParagraphSpacing(result.text);
            if (normalized !== result.text) {
                result = Object.assign({}, result, { text: normalized, format: result.format + "+paragraphs" });
            }
        }
        const rawLength = result.text.length;
        if (!result.parsed || !filter.enabled) return Object.assign({}, result, { rawLength, filtered: false });
        let text = applyFilter(result.text, filter);
        // 标签过滤可能再次留下空白行；最终输出前再对 content 正文统一收敛一次。
        text = normalizeContentParagraphSpacing(text);
        if (!text.trim()) return Object.assign({}, result, { rawLength, filtered: false });
        return Object.assign({}, result, { text, rawLength, filtered: true });
    }
    root.OvoParser = { parse, extractCachedText, extractCachedTextBase, unwrapSegmentJson, restoreBreaks, applyFilter, stripActCurtainTags, defaults };
})(typeof window !== "undefined" ? window : globalThis);
