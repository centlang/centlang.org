const DEFAULT_CODE = `with std::io;

fn main() {
    io::println("Hello, world!");
}`;

const API_URL = "https://api.centlang.org";
const QR_CODE_REM = 23;
const ERROR_DURATION_MS = 5000;
const MAX_ERRORS = 5;

const editorTextarea = document.getElementById("editor-textarea");
const editorPre = document.getElementById("editor-pre");

const lines = document.getElementById("lines");

const loading = document.getElementById("loading");
const stdout = document.getElementById("stdout");
const stderr = document.getElementById("stderr");
const system = document.getElementById("system");
const errorContainer = document.getElementById("error-container");

const compilationMode = document.getElementById("compilation-mode");

const cfTurnstile = document.getElementById("cf-turnstile");
let turnstileWidget;

const shareMenu = document.getElementById("share-menu");
const snippetUrl = document.getElementById("snippet-url");
const snippetQrDiv = document.getElementById("snippet-qr");

let snippetQr = null;

let currentQrUrl = "";
let currentQrPxSize = 0;

editorTextarea.addEventListener("input", () => {
    updateLineNumbers();
    updateHighlight();
    localStorage.setItem("code", editorTextarea.value);
});

editorTextarea.addEventListener("scroll", () => {
    lines.scrollTop = editorTextarea.scrollTop;
    editorPre.scrollTop = editorTextarea.scrollTop;
    editorPre.scrollLeft = editorTextarea.scrollLeft;
});

function insertTextAt(start, end, text) {
    editorTextarea.focus();
    editorTextarea.setSelectionRange(start, end);
    document.execCommand("insertText", false, text);
}

function deleteRange(start, end) {
    editorTextarea.focus();
    editorTextarea.setSelectionRange(start, end);
    document.execCommand("delete");
}

editorTextarea.addEventListener("keydown", function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) {
        return;
    }

    const value = this.value;
    const start = this.selectionStart;
    const end = this.selectionEnd;

    let lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
    let lineEnd = value.indexOf("\n", start === end ? end : end - 1);

    if (lineEnd === -1) {
        lineEnd = value.length;
    }

    if (e.key === "Backspace" && start === end) {
        const before = value.slice(lineStart, start);

        if (!/^ +$/.test(before)) {
            return;
        }

        let remove = before.length % 4;

        if (remove == 0) {
            remove = 4;
        }

        e.preventDefault();
        deleteRange(start - remove, start);

        return;
    }

    const original = value.slice(lineStart, lineEnd);

    if (e.key === "Enter") {
        e.preventDefault();

        const indent = original.match(/^[ \t]*/)[0];
        insertTextAt(start, this.selectionEnd, "\n" + indent);

        return;
    }

    if (e.key !== "Tab") {
        return;
    }

    e.preventDefault();

    if (start === end && !e.shiftKey) {
        insertTextAt(start, start, "    ");
        return;
    }

    const lines = original.split("\n");
    let changed = false;

    const updatedLines = lines.map((line) => {
        if (!e.shiftKey) {
            changed = true;
            return "    " + line;
        }

        const stripped = line.replace(/^(?: {1,4}|\t)/, "");

        if (stripped !== line) {
            changed = true;
        }

        return stripped;
    });

    if (!changed) {
        return;
    }

    const updated = updatedLines.join("\n");

    function mapPosition(pos) {
        let oldOffset = 0;
        let newOffset = 0;

        for (let i = 0; i < lines.length; ++i) {
            const oldLength = lines[i].length;
            const newLength = updatedLines[i].length;

            if (oldOffset + oldLength >= pos) {
                const shifted = newLength - oldLength + pos - oldOffset;
                return newOffset + Math.max(0, shifted);
            }

            oldOffset += oldLength + 1;
            newOffset += newLength + 1;
        }

        return updated.length - original.length + pos;
    }

    insertTextAt(lineStart, lineEnd, updated);

    editorTextarea.setSelectionRange(
        lineStart + mapPosition(start - lineStart),
        lineStart + mapPosition(end - lineStart),
    );
});

function updateLineNumbers() {
    const length = editorTextarea.value.split("\n").length;
    let numbers = "";

    for (let i = 1; i <= length; ++i) {
        numbers += i + "\n";
    }

    lines.textContent = numbers;
}

function updateHighlight() {
    editorPre.innerHTML = highlightCent(editorTextarea.value) + " ";
}

function updateEditor() {
    updateLineNumbers();
    updateHighlight();
}

function escapeHtml(input) {
    return input
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function ansiStateToStyle(state) {
    const fg = {
        30: "var(--ansi-black)",
        31: "var(--ansi-red)",
        32: "var(--ansi-green)",
        33: "var(--ansi-yellow)",
        34: "var(--ansi-blue)",
        35: "var(--ansi-magenta)",
        36: "var(--ansi-cyan)",
        37: "var(--ansi-white)",
    };

    const bg = {
        40: "var(--ansi-black)",
        41: "var(--ansi-red)",
        42: "var(--ansi-green)",
        43: "var(--ansi-yellow)",
        44: "var(--ansi-blue)",
        45: "var(--ansi-magenta)",
        46: "var(--ansi-cyan)",
        47: "var(--ansi-white)",
    };

    let result = "";

    if (state.fg) {
        result += `color:${fg[state.fg]};`;
    }

    if (state.bg) {
        result += `background-color:${bg[state.bg]};`;
    }

    if (state.bold) {
        result += "font-weight:700;";
    }

    if (state.italic) {
        result += "font-style:italic;";
    }

    if (state.underline && state.strikethrough) {
        result += "text-decoration:underline line-through;";
    } else if (state.underline) {
        result += "text-decoration:underline;";
    } else if (state.strikethrough) {
        result += "text-decoration:line-through;";
    }

    return result;
}

function ansiToHtml(input) {
    const ANSI_CSI = /\x1b\[([0-9;]*)m/g;

    const RESET_STATE = {
        bold: false,
        italic: false,
        underline: false,
        strikethrough: false,
        fg: null,
        bg: null,
    };

    let match = ANSI_CSI.exec(input);
    let lastIndex = 0;

    let state = Object.assign({}, RESET_STATE);
    let result = "";

    while (match) {
        result += `<span style="${ansiStateToStyle(state)}">${escapeHtml(input.substring(lastIndex, match.index))}</span>`;

        for (const c of match[1].split(";").map(Number)) {
            switch (c) {
                case 0:
                    state = Object.assign({}, RESET_STATE);
                    continue;
                case 1:
                    state.bold = true;
                    continue;
                case 3:
                    state.italic = true;
                    continue;
                case 4:
                    state.underline = true;
                    continue;
                case 9:
                    state.strikethrough = true;
                    continue;
                case 22:
                    state.bold = false;
                    continue;
                case 23:
                    state.italic = false;
                    continue;
                case 24:
                    state.underline = false;
                    continue;
                case 29:
                    state.strikethrough = false;
                    continue;
            }

            if (c >= 30 && c <= 37) {
                state.fg = c;
            } else if (c >= 40 && c <= 47) {
                state.bg = c;
            }
        }

        lastIndex = ANSI_CSI.lastIndex;
        match = ANSI_CSI.exec(input);
    }

    return result + escapeHtml(input.substring(lastIndex));
}

function formatError(response, result) {
    return `${response.status}: ${result.detail ?? result.error}`;
}

async function runCodeOnServer(token) {
    loading.style.display = "block";
    stderr.textContent = "";
    stdout.textContent = "";
    system.textContent = "";

    try {
        const response = await fetch(`${API_URL}/run`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                code: editorTextarea.value,
                mode: compilationMode.value,
                token,
            }),
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(formatError(response, result));
        }

        stderr.innerHTML = ansiToHtml(result.stderr).trim();
        stdout.innerHTML = ansiToHtml(result.stdout).trim();
        system.textContent = `Program returned ${result.exit}`;
    } catch (error) {
        stderr.innerHTML = "";
        stdout.innerHTML = "";
        system.textContent = "Failed to run code";
        showError(error.message);
    }

    loading.style.display = "none";
}

async function runCode() {
    cfTurnstile.style.display = "block";

    if (!turnstileWidget) {
        turnstileWidget = turnstile.render(cfTurnstile, {
            sitekey: "0x4AAAAAACtStz2DeaTLIcwN",
            callback: (token) => {
                cfTurnstile.style.display = "none";
                runCodeOnServer(token);
            },
        });
    } else {
        turnstile.reset(turnstileWidget);
    }

    turnstile.execute(turnstileWidget);
}

function updateSnippetQr(url) {
    const pxSize =
        QR_CODE_REM *
        parseFloat(getComputedStyle(document.documentElement).fontSize);

    const options = {
        text: url,
        width: pxSize,
        height: pxSize,
    };

    if (!snippetQr) {
        snippetQr = new QRCode(snippetQrDiv, options);
        currentQrPxSize = pxSize;
        currentQrUrl = url;
        return;
    }

    if (currentQrPxSize === pxSize && currentQrUrl === url) {
        return;
    }

    snippetQrDiv.innerHTML = "";

    snippetQr = new QRCode(snippetQrDiv, {
        text: url,
        width: pxSize,
        height: pxSize,
    });

    currentQrPxSize = pxSize;
    currentQrUrl = url;
}

async function shareSnippet() {
    try {
        const response = await fetch(`${API_URL}/s`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                code: editorTextarea.value,
            }),
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(formatError(response, result));
        }

        let url = `${location.origin + location.pathname}`;

        if (url.endsWith("/")) {
            url = url.slice(0, -1);
        }

        url += `/?s=${result.id}`;

        snippetUrl.href = url;
        snippetUrl.textContent = url;

        updateSnippetQr(url);
        shareMenu.style.opacity = "1";
    } catch (error) {
        showError(error.message);
    }
}

function closeShareMenu() {
    shareMenu.style.opacity = "0";
}

async function fetchSnippet(snippetId) {
    const response = await fetch(`${API_URL}/s/${snippetId}`);
    const result = await response.json();

    if (!response.ok) {
        throw new Error(formatError(response, result));
    }

    return result.code;
}

function getStorageOrDefaultCode() {
    return localStorage.getItem("code") ?? DEFAULT_CODE;
}

function removeError(element) {
    if (!element.isConnected) {
        return;
    }

    if (element.classList.contains("fade-out")) {
        return;
    }

    element.classList.add("fade-out");

    element.addEventListener(
        "animationend",
        () => {
            element.remove();
        },
        { once: true },
    );
}

function showError(message) {
    const error = document.createElement("div");

    error.className = "error";
    error.textContent = message;

    errorContainer.appendChild(error);

    const errors = errorContainer.querySelectorAll(".error:not(.fade-out)");

    if (errors.length > MAX_ERRORS) {
        removeError(errors[0]);
    }

    setTimeout(() => {
        removeError(error);
    }, ERROR_DURATION_MS);
}

function highlightCent(input) {
    const TOKENS = [
        { className: "Comment", regex: /\/\/.*/y },
        { className: "String", regex: /"(?:\\.|[^"\\])*"/y },
        { className: "Character", regex: /'(?:\\.|[^'\\])*'/y },
        { className: "Number", regex: /\b[0-9][0-9_]*\b/y },
        { className: "Number", regex: /\b0x[0-9a-fA-F_]*\b/y },
        { className: "Number", regex: /\b0b[01_]*\b/y },
        { className: "Number", regex: /\b0o[0-7_]*\b/y },
        { className: "Number", regex: /\b[0-9][0-9_]*\.[0-9_]\+\b/y },
        {
            className: "Keyword",
            regex: /\b(pub|fn|type|union|enum|in|let|mut|const|defer)\b/y,
        },
        {
            className: "Keyword",
            regex: /\b(extern|distinct|untagged|symbol)\b/y,
        },
        {
            className: "Statement",
            regex: /\b(if|else|switch|return|break|continue|unreachable|while|for)\b/y,
        },
        { className: "Statement", regex: /\bwith\b/y },
        { className: "Boolean", regex: /\b(true|false)\b/y },
        { className: "Constant", regex: /\b(null|undefined)\b/y },
        {
            className: "Type",
            regex: /\b(i8|i16|i32|i64|isize|u8|u16|u32|u64|usize|f32|f64|bool|never)\b/y,
        },
        {
            className: "Operator",
            regex: /(?:\+|-|\*|\/|%|!|&|\||\^|<|>|=)=?|\|\||&&/y,
        },
    ];

    let result = "";
    let index = 0;

    while (index < input.length) {
        let matched = false;

        for (const t of TOKENS) {
            t.regex.lastIndex = index;
            const match = t.regex.exec(input);

            if (match) {
                result += `<span class="${t.className}">${escapeHtml(match[0])}</span>`;
                index = t.regex.lastIndex;
                matched = true;
                break;
            }
        }

        if (!matched) {
            result += escapeHtml(input[index]);
            ++index;
        }
    }

    return result;
}

const url = new URL(document.URL);

const paramsCode = url.searchParams.get("code");
const snippetId = url.searchParams.get("s");

if (paramsCode) {
    editorTextarea.value = paramsCode;
    updateEditor();
} else if (snippetId) {
    fetchSnippet(snippetId)
        .then((code) => {
            editorTextarea.value = code;
            updateEditor();
        })
        .catch((error) => {
            editorTextarea.value = getStorageOrDefaultCode();
            updateEditor();
            showError(error.message);
        });
} else {
    editorTextarea.value = getStorageOrDefaultCode();
    updateEditor();
}

let resizeTimeout;

const observer = new ResizeObserver(() => {
    if (!snippetUrl.href) return;

    clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => updateSnippetQr(snippetUrl.href), 100);
});

observer.observe(snippetQrDiv.parentNode);
