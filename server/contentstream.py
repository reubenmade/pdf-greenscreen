"""Tokenizer for PDF content streams that preserves byte offsets.

We need offsets (not just parsed operators) because rendering a subset of a
page works by splicing the raw stream bytes: painting operators that are not
selected get replaced in place, everything else is left byte-for-byte intact.
"""
import re

_WS = b" \t\r\n\x0c\x00"
_DELIM = b"()<>[]{}/%"
_TOKEN_END = _WS + _DELIM
_NUM_RE = re.compile(rb"[+-]?(?:\d+\.?\d*|\.\d+)")


class Token:
    __slots__ = ("kind", "value", "start", "end")

    def __init__(self, kind, value, start, end):
        self.kind = kind  # "num" | "name" | "str" | "op" | "arr" | "dict"
        self.value = value
        self.start = start
        self.end = end

    def __repr__(self):
        return f"Token({self.kind}, {self.value!r}, {self.start}:{self.end})"


def tokenize(data):
    """Yield Tokens. Arrays and dicts are returned as single tokens (value = nested list)."""
    n = len(data)
    i = 0
    stack = []  # for nested arrays/dicts: list of (kind, items, start)
    out = []

    def emit(tok):
        if stack:
            stack[-1][1].append(tok)
        else:
            out.append(tok)

    while i < n:
        c = data[i : i + 1]
        if c in _WS:
            i += 1
            continue
        if c == b"%":
            j = data.find(b"\n", i)
            i = n if j < 0 else j + 1
            continue
        start = i
        if c == b"(":
            depth = 0
            j = i
            while j < n:
                ch = data[j : j + 1]
                if ch == b"\\":
                    j += 2
                    continue
                if ch == b"(":
                    depth += 1
                elif ch == b")":
                    depth -= 1
                    if depth == 0:
                        j += 1
                        break
                j += 1
            emit(Token("str", data[start + 1 : j - 1], start, j))
            i = j
            continue
        if c == b"<":
            if data[i : i + 2] == b"<<":
                stack.append(("dict", [], start))
                i += 2
                continue
            j = data.find(b">", i)
            j = n if j < 0 else j + 1
            emit(Token("str", data[start + 1 : j - 1], start, j))
            i = j
            continue
        if c == b">":
            if data[i : i + 2] == b">>" and stack and stack[-1][0] == "dict":
                kind, items, s = stack.pop()
                emit(Token("dict", items, s, i + 2))
                i += 2
                continue
            i += 1
            continue
        if c == b"[":
            stack.append(("arr", [], start))
            i += 1
            continue
        if c == b"]":
            if stack and stack[-1][0] == "arr":
                kind, items, s = stack.pop()
                emit(Token("arr", items, s, i + 1))
            i += 1
            continue
        if c == b"/":
            j = i + 1
            while j < n and data[j : j + 1] not in _TOKEN_END:
                j += 1
            emit(Token("name", data[start + 1 : j].decode("latin-1"), start, j))
            i = j
            continue
        if c in b"{}":
            i += 1
            continue
        m = _NUM_RE.match(data, i)
        if m and (m.end() >= n or data[m.end() : m.end() + 1] in _TOKEN_END):
            emit(Token("num", float(m.group(0)), start, m.end()))
            i = m.end()
            continue
        j = i
        while j < n and data[j : j + 1] not in _TOKEN_END:
            j += 1
        if j == i:
            i += 1
            continue
        op = data[start:j].decode("latin-1")
        if op == "BI":
            # Inline image: skip to the EI operator, treating the whole thing as one op.
            k = data.find(b"EI", j)
            while k >= 0 and not (data[k - 1 : k] in _WS and (k + 2 >= n or data[k + 2 : k + 3] in _WS)):
                k = data.find(b"EI", k + 2)
            end = n if k < 0 else k + 2
            emit(Token("op", "BI", start, end))
            i = end
            continue
        emit(Token("op", op, start, j))
        i = j
    return out


def instructions(data):
    """Yield (operands, op_token, operands_start) for each operator in the stream."""
    operands = []
    for tok in tokenize(data):
        if tok.kind == "op":
            start = operands[0].start if operands else tok.start
            yield operands, tok, start
            operands = []
        else:
            operands.append(tok)
